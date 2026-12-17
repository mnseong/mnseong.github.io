/*
 * Profile photo -> drag to orbit a 3D point map of the photo.
 *
 * The still photo is shown at rest. When it is dragged, a WebGL2 renderer draws one opaque point
 * per pixel at its metric depth (Apple Depth Pro 2, single-image feed-forward prediction), so the
 * scene turns in real 3D. Pixels on depth edges get no point, nothing is blended or
 * interpolated, and empty space is black. Left alone it slowly orbits (figure-eight path, like a
 * paper demo); dragging takes over with no orbit limits, and on release the slow orbit resumes
 * around the new pose. Double-click recentres on the photo; pinch (or ctrl + scroll) zooms.
 *
 * Two layers, z-buffered: the person (photo pixels inside the person) and the background (the
 * person-free version of the photo, so what was behind the person is there when you turn).
 * Data: images/neurips2026-depth.json lists each layer's depth file (16-bit log depth + depth
 * step, gzip) and colour image.
 * Visitors who prefer reduced motion can still drag it in 3D, but it never moves on its own.
 * Phones: one-finger drag turns it, two fingers zoom, double-tap recentres; the point map is drawn
 * at half density there (points twice as big) unless zoomed in. If the browser drops the GPU
 * context (iOS does this after app switches), the still photo comes back and the 3D view is
 * rebuilt when the page is visible again.
 */
(function () {
  'use strict';

  var card = document.querySelector('.photo-card');
  if (!card) return;
  var REDUCE = matchMedia('(prefers-reduced-motion: reduce)').matches;   // no idle orbit
  var LITE = matchMedia('(pointer: coarse)').matches;                   // phones / tablets

  // ------------------------------------------------------------------ camera state
  var DEG = Math.PI / 180;
  var YAW_PER_PX = 0.45 * DEG, PITCH_PER_PX = 0.3 * DEG;
  var MIN_ZOOM = 0.25, MAX_ZOOM = 2.2;
  // Idle motion, like a novel-view-synthesis demo: a figure-eight (∞) path around wherever the
  // view was left: yaw swings once while pitch swings twice per loop. It eases in from zero, so
  // it starts exactly at the photo (or the released pose).
  // Asymmetric in yaw: turning toward +yaw runs past the photo's left edge (black), so that side
  // swings only ORBIT_YAW_OPEN; the other side keeps the full ORBIT_YAW_FULL.
  var ORBIT_YAW_OPEN = 6 * DEG, ORBIT_YAW_FULL = 16 * DEG;
  var ORBIT_PITCH = 4.5 * DEG, ORBIT_PERIOD = 13, ORBIT_EASE_IN = 1.6;  // s
  var cam = { yaw: 0, pitch: 0, zoom: 1 };          // current (smoothed)
  var goal = { yaw: 0, pitch: 0, zoom: 1 };         // where the hand put it = centre of the orbit
  var orbit = { on: false, amp: 0, phase: 0 };
  var lift = 0, liftGoal = 0;
  var view = null, raf = 0, last = 0, onScreen = true;
  var pointers = {}, dragging = false, px0 = 0, py0 = 0, pinch0 = 0, zoom0 = 1;
  var tap = null, lastTap = null;                    // touch: double-tap recentres

  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function atRest() {
    return Math.abs(cam.yaw) + Math.abs(cam.pitch) + Math.abs(cam.zoom - 1) < 0.002 && lift < 0.01;
  }
  function orbitOffset() {
    var e = orbit.amp * orbit.amp * (3 - 2 * orbit.amp);                 // smoothstep ease-in
    // a*sin + b*sin^2: smooth, crosses the photo view at the same speed both ways, and peaks at
    // +ORBIT_YAW_OPEN on one side and -ORBIT_YAW_FULL on the other
    var sn = Math.sin(orbit.phase);
    var yaw = 0.5 * (ORBIT_YAW_OPEN + ORBIT_YAW_FULL) * sn + 0.5 * (ORBIT_YAW_OPEN - ORBIT_YAW_FULL) * sn * sn;
    return [e * yaw, -e * ORBIT_PITCH * Math.sin(2 * orbit.phase)];   // first move: scene goes down
  }

  function frame(now) {
    var dt = (now - last) / 1000;
    if (!(dt > 0)) dt = 1 / 60;
    if (dt > 0.05) dt = 0.05;
    last = now;
    var orbiting = orbit.on && onScreen && !document.hidden && !dragging;
    if (orbiting) {
      orbit.amp = Math.min(1, orbit.amp + dt / ORBIT_EASE_IN);
      orbit.phase -= dt * 2 * Math.PI / ORBIT_PERIOD;   // direction along the figure-eight (user-chosen)
    }
    var o = orbitOffset();
    var ty = goal.yaw + o[0], tp = goal.pitch + o[1];
    var a = 1 - Math.exp(-dt * 14);                  // smooth follow, no overshoot
    cam.yaw += (ty - cam.yaw) * a;
    cam.pitch += (tp - cam.pitch) * a;
    cam.zoom += (goal.zoom - cam.zoom) * a;
    lift += (liftGoal - lift) * Math.min(1, dt * 12);
    var moving = dragging || orbiting || Math.abs(ty - cam.yaw) + Math.abs(tp - cam.pitch) +
      Math.abs(goal.zoom - cam.zoom) + Math.abs(liftGoal - lift) > 0.0005;
    if (!moving) { cam.yaw = ty; cam.pitch = tp; cam.zoom = goal.zoom; lift = liftGoal; }
    apply();
    raf = moving ? requestAnimationFrame(frame) : 0;
  }
  function kick() {
    if (!raf) { last = performance.now(); raf = requestAnimationFrame(frame); }
  }
  function apply() {
    card.classList.toggle('is-turned', !atRest());
    card.style.transform = 'scale(' + (1 + 0.03 * lift).toFixed(4) + ')';
    card.style.boxShadow = '0 ' + (10 + 16 * lift).toFixed(1) + 'px ' + (22 + 26 * lift).toFixed(1) +
      'px -10px rgba(0,0,0,' + (0.22 + 0.16 * lift).toFixed(3) + ')';
    if (view) view.render(cam, atRest());
  }

  function pinchDist() {
    var ids = Object.keys(pointers);
    if (ids.length < 2) return 0;
    var a = pointers[ids[0]], b = pointers[ids[1]];
    return Math.hypot(a.x - b.x, a.y - b.y);
  }
  card.addEventListener('pointerdown', function (e) {
    if (!view || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.preventDefault();
    pointers[e.pointerId] = { x: e.clientX, y: e.clientY };
    try { card.setPointerCapture(e.pointerId); } catch (err) {}
    if (!dragging) {                                 // fold the idle orbit into the pose: no jump
      var o = orbitOffset();
      goal.yaw += o[0]; goal.pitch += o[1]; orbit.amp = 0;
    }
    dragging = true; liftGoal = 1;
    px0 = e.clientX; py0 = e.clientY;
    tap = Object.keys(pointers).length === 1 && e.pointerType !== 'mouse' ?
      { x: e.clientX, y: e.clientY, t: performance.now(), moved: 0 } : null;
    if (Object.keys(pointers).length === 2) { pinch0 = pinchDist(); zoom0 = goal.zoom; }
    card.classList.add('is-dragging');
    kick();
  });
  card.addEventListener('pointermove', function (e) {
    if (!pointers[e.pointerId]) return;
    pointers[e.pointerId] = { x: e.clientX, y: e.clientY };
    if (Object.keys(pointers).length >= 2) {
      if (pinch0 > 0) goal.zoom = clamp(zoom0 * pinchDist() / pinch0, MIN_ZOOM, MAX_ZOOM);
      return;
    }
    if (tap) tap.moved += Math.abs(e.clientX - px0) + Math.abs(e.clientY - py0);
    goal.yaw -= (e.clientX - px0) * YAW_PER_PX;     // grab-and-turn: the person follows the hand
    goal.pitch += (e.clientY - py0) * PITCH_PER_PX;  // no limits: free orbit like a 3D viewer
    px0 = e.clientX; py0 = e.clientY;
  });
  function release(e) {
    if (!pointers[e.pointerId]) return;
    delete pointers[e.pointerId];
    var left = Object.keys(pointers);
    if (left.length === 1) { px0 = pointers[left[0]].x; py0 = pointers[left[0]].y; pinch0 = 0; }
    if (left.length) { tap = null; return; }
    dragging = false; liftGoal = 0;
    card.classList.remove('is-dragging');
    if (tap && e.type === 'pointerup' && tap.moved < 10 && performance.now() - tap.t < 300) {
      var now = performance.now();
      if (lastTap && now - lastTap.t < 350 && Math.hypot(tap.x - lastTap.x, tap.y - lastTap.y) < 40) {
        lastTap = null; recentre(); return;
      }
      lastTap = { x: tap.x, y: tap.y, t: now };
    }
    tap = null;
    kick();
  }
  card.addEventListener('pointerup', release);
  card.addEventListener('pointercancel', release);
  card.addEventListener('lostpointercapture', release);
  function recentre() {
    if (!view) return;
    // take the short way home around the circle
    cam.yaw = Math.atan2(Math.sin(cam.yaw), Math.cos(cam.yaw));
    cam.pitch = Math.atan2(Math.sin(cam.pitch), Math.cos(cam.pitch));
    goal.yaw = goal.pitch = 0; goal.zoom = 1;
    kick();
  }
  card.addEventListener('dblclick', recentre);
  card.addEventListener('wheel', function (e) {
    if (!view || !e.ctrlKey) return;                 // trackpad pinch / ctrl+scroll only
    e.preventDefault();
    goal.zoom = clamp(goal.zoom * Math.exp(-e.deltaY * 0.01), MIN_ZOOM, MAX_ZOOM);
    kick();
  }, { passive: false });
  window.addEventListener('resize', function () { if (view && !raf) apply(); });
  // pause the idle orbit when the photo is off screen or the tab is hidden
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (entries) {
      onScreen = entries[0].isIntersecting;
      if (onScreen && view) kick();
    }).observe(card);
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden && view) kick(); });

  // ------------------------------------------------------------------ point-map renderer
  // One opaque square point per photo pixel that has a depth; z-buffered, no blending, no sort.
  var VS = [
    '#version 300 es',
    'precision highp float; precision highp int;',
    'precision highp usampler2D; precision highp sampler2D;',
    'uniform usampler2D uDepth; uniform sampler2D uColor; uniform sampler2D uStep; uniform float uStepMax;',
    'uniform int uWidth; uniform vec2 uLogZ; uniform float uLevels;',
    'uniform float uSrcF; uniform vec2 uSrcC;',
    'uniform mat3 uR; uniform vec3 uT; uniform float uDist; uniform float uFocal; uniform vec2 uPP;',
    'uniform vec2 uViewport; uniform bool uFrontOnly; uniform int uStride; uniform int uCols;',
    'out vec3 vColor;',
    'void cull() { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); gl_PointSize = 0.0; }',
    'void main() {',
    '  ivec2 px = ivec2(gl_VertexID % uCols, gl_VertexID / uCols) * uStride;',   // every uStride-th pixel
    '  uint q = texelFetch(uDepth, px, 0).r;',
    '  if (q == 0u) { cull(); return; }',                       // no point here
    '  float z = exp(uLogZ.x + (uLogZ.y - uLogZ.x) * float(q - 1u) / uLevels);',
    '  vec3 c = vec3((vec2(px) + 0.5 - uSrcC) / uSrcF * z, z);',
    '  vec3 p = uR * (c - uT) + uT * uDist;',
    '  if (p.z < 0.05) { cull(); return; }',
    // only drawn while seen from the photo's side (it is a single view: there is no back)
    '  float cosv = dot(uR * normalize(c), normalize(p));',
    '  if (uFrontOnly && cosv < -0.2) { cull(); return; }',
    '  vec2 s = uFocal * p.xy / p.z + uPP;',
    '  gl_Position = vec4(s.x / uViewport.x * 2.0 - 1.0, 1.0 - s.y / uViewport.y * 2.0,',
    '                     clamp(log(p.z / 0.05) / log(2000.0) * 2.0 - 1.0, -1.0, 1.0), 1.0);',
    // the footprint of one source pixel at this distance (slightly enlarged to close cracks)
    // turned away from the photo's view, a pixel's surface patch also spans its depth step to the
    // neighbours: grow the point by that much (no blending, just a bigger square)
    // (half the step: the neighbour covers the other half; capped so steep edges stay crisp)
    '  float front = z / uSrcF, along = 0.5 * texelFetch(uStep, px, 0).r * uStepMax * z * sqrt(max(1.0 - cosv * cosv, 0.0));',
    '  float size = 1.25 * uFocal * min(length(vec2(front, along)), 3.0 * front) / p.z;',
    '  gl_PointSize = clamp(size * float(uStride), 1.0, 64.0);',                // sparser = bigger squares
    '  vColor = texelFetch(uColor, px, 0).rgb;',
    '}'
  ].join('\n');

  var FS = [
    '#version 300 es',
    'precision highp float;',
    'in vec3 vColor; out vec4 outColor;',
    'void main() { outColor = vec4(vColor, 1.0); }'
  ].join('\n');

  function compile(gl, vs, fs) {
    function sh(type, src) {
      var s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    }
    var p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return p;
  }

  function gunzip(buf) {
    var bytes = new Uint8Array(buf);
    if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return Promise.resolve(bytes);
    if (typeof DecompressionStream === 'undefined') return Promise.reject(new Error('no gzip'));
    var stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).arrayBuffer().then(function (b) { return new Uint8Array(b); });
  }

  // 16-bit quantized log depth, row-wise delta coded, stored as low-byte plane + high-byte plane.
  function decodeDepth(meta, raw) {
    var W = meta.width, H = meta.height, N = W * H;
    var out = new Uint16Array(N), lo = raw.subarray(0, N), hi = raw.subarray(N, 2 * N);
    var step = new Uint8Array(N), st = raw.subarray(2 * N, 3 * N);
    for (var y = 0; y < H; y++) {
      var acc = 0;
      for (var x = 0; x < W; x++) {
        var i = y * W + x;
        acc = (acc + (lo[i] | hi[i] << 8)) & 0xffff;
        out[i] = acc;
      }
      var a8 = 0;
      for (x = 0; x < W; x++) { a8 = (a8 + st[y * W + x]) & 255; step[y * W + x] = a8; }
    }
    return { depth: out, step: step };
  }

  function loadImage(src) {
    var img = new Image();
    img.src = src;
    return img.decode().then(function () { return img; });
  }

  function pointsView(onLost) {
    var metaUrl = card.dataset.depthMeta;
    var photo = card.querySelector('.photo-base');
    if (!metaUrl || !photo) return Promise.reject(new Error('no depth map'));
    var canvas = document.createElement('canvas');
    canvas.className = 'photo-splat';
    canvas.setAttribute('aria-hidden', 'true');
    var gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: true, stencil: false,
      powerPreference: 'high-performance' });
    if (!gl) return Promise.reject(new Error('no webgl2'));
    canvas.addEventListener('webglcontextlost', function (e) { e.preventDefault(); if (onLost) onLost(); });

    return fetch(metaUrl).then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(function (meta) {
        if (meta.version !== 4) throw new Error('unsupported depth format');
        // each layer: a depth map + the colour image whose pixels it lifts into 3D
        return Promise.all(meta.layers.map(function (L) {
          return Promise.all([
            fetch(L.depth).then(function (r) { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); })
              .then(gunzip),
            loadImage(L.color)
          ]).then(function (res) { return { L: L, raw: res[0], img: res[1] }; });
        })).then(function (loaded) { return { meta: meta, loaded: loaded }; });
      })
      .then(function (data) {
        var meta = data.meta, W = meta.width, H = meta.height;
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        function tex(internal, format, type, src, w, h) {
          var t = gl.createTexture();
          gl.bindTexture(gl.TEXTURE_2D, t);
          if (w) gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, src);
          else gl.texImage2D(gl.TEXTURE_2D, 0, internal, format, type, src);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
          return t;
        }
        var layers = data.loaded.map(function (d) {
          if (d.img.naturalWidth !== W || d.img.naturalHeight !== H) throw new Error('colour/depth size mismatch');
          var dec = decodeDepth(meta, d.raw);
          return {
            L: d.L,
            depth: tex(gl.R16UI, gl.RED_INTEGER, gl.UNSIGNED_SHORT, dec.depth, W, H),
            step: tex(gl.R8, gl.RED, gl.UNSIGNED_BYTE, dec.step, W, H),
            color: tex(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, d.img)
          };
        });

        var prog = compile(gl, VS, FS);
        var U = {};
        ['uDepth', 'uColor', 'uStep', 'uStepMax', 'uWidth', 'uLogZ', 'uLevels', 'uSrcF', 'uSrcC', 'uR', 'uT',
         'uDist', 'uFocal', 'uPP', 'uViewport', 'uFrontOnly', 'uStride', 'uCols'].forEach(function (n) {
          U[n] = gl.getUniformLocation(prog, n);
        });
        var vao = gl.createVertexArray();               // no attributes: gl_VertexID indexes pixels

        var dpr = 1, CW = 0, CH = 0;
        function resize() {
          dpr = Math.min(window.devicePixelRatio || 1, 2);
          CW = Math.round(card.clientWidth * dpr); CH = Math.round(card.clientHeight * dpr);
          if (canvas.width !== CW || canvas.height !== CH) { canvas.width = CW; canvas.height = CH; }
        }
        // Same framing as the CSS of the still photo (106% box, object-fit cover, 30% 50%).
        function intrinsics() {
          var cw = card.clientWidth, ch = card.clientHeight, S = meta.size;
          var boxW = 1.06 * cw, boxH = 1.06 * ch, k = Math.max(boxW, boxH) / S;
          var left = -0.03 * cw + 0.3 * (boxW - k * S), top = -0.03 * ch + 0.5 * (boxH - k * S);
          return [dpr * k * meta.f, dpr * (k * meta.cx + left), dpr * (k * meta.cy + top)];
        }
        function rotation(c) {
          var cy = Math.cos(c.yaw), sy = Math.sin(c.yaw), cp = Math.cos(c.pitch), sp = Math.sin(c.pitch);
          // R = Rx(pitch) * Ry(yaw), column-major (OpenCV camera axes: x right, y down, z forward)
          return [cy, sp * sy, -cp * sy, 0, cp, sp, sy, -sp * cy, cp * cy];
        }
        function draw(c) {
          resize();
          var K = intrinsics();
          gl.viewport(0, 0, CW, CH);
          gl.clearColor(0, 0, 0, 1);
          gl.clearDepth(1);
          gl.enable(gl.DEPTH_TEST);
          gl.depthFunc(gl.LESS);
          gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
          gl.useProgram(prog);
          gl.uniform1i(U.uDepth, 0); gl.uniform1i(U.uColor, 1); gl.uniform1i(U.uStep, 2);
          gl.uniform1i(U.uWidth, W);
          gl.uniform1f(U.uSrcF, meta.f);
          gl.uniform2f(U.uSrcC, meta.cx, meta.cy);
          gl.uniformMatrix3fv(U.uR, false, rotation(c));
          gl.uniform3fv(U.uT, meta.pivot);
          gl.uniform1f(U.uDist, 1 / c.zoom);
          gl.uniform1f(U.uFocal, K[0]);
          gl.uniform2f(U.uPP, K[1], K[2]);
          gl.uniform2f(U.uViewport, CW, CH);
          gl.uniform1i(U.uFrontOnly, meta.frontOnly ? 1 : 0);
          // phones: half density (a quarter of the points) unless zoomed in, to keep the orbit smooth
          var stride = LITE && c.zoom <= 1.3 ? 2 : 1, cols = Math.ceil(W / stride), rows = Math.ceil(H / stride);
          gl.uniform1i(U.uStride, stride);
          gl.uniform1i(U.uCols, cols);
          gl.bindVertexArray(vao);
          layers.forEach(function (ly) {                  // z-buffer decides who is in front
            gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, ly.depth);
            gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, ly.color);
            gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, ly.step);
            gl.uniform2fv(U.uLogZ, ly.L.logZ);
            gl.uniform1f(U.uLevels, ly.L.levels);
            gl.uniform1f(U.uStepMax, ly.L.stepMax || 0.05);
            gl.drawArrays(gl.POINTS, 0, cols * rows);
          });
          gl.bindVertexArray(null);
        }

        var glare = card.querySelector('.photo-glare');
        card.insertBefore(canvas, glare);
        draw({ yaw: 0, pitch: 0, zoom: 1 });           // warm-up while still hidden
        return {
          render: function (c, rest) {
            if (gl.isContextLost()) return;
            if (!rest) draw(c);
            card.classList.toggle('is-splat-live', !rest);
          }
        };
      });
  }

  // ------------------------------------------------------------------ start
  var started = false;
  function load() {
    if (started) return;
    started = true;
    window.removeEventListener('pointerover', onIntent, true);
    pointsView(lost).then(function (v) {
      view = v;
      card.classList.add('is-3d');
      orbit.on = !REDUCE;                              // turn gently on its own until grabbed
      apply();
      kick();
    }, function (err) {
      if (window.console) console.warn('3D photo unavailable:', err && err.message);
    });
  }
  // GPU context dropped: back to the still photo now, rebuild the 3D view once visible again
  function lost() {
    view = null; orbit.on = false; orbit.amp = 0; dragging = false; pointers = {}; tap = null;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    cam.yaw = cam.pitch = goal.yaw = goal.pitch = 0; cam.zoom = goal.zoom = 1; lift = liftGoal = 0;
    card.classList.remove('is-3d', 'is-splat-live', 'is-dragging', 'is-turned');
    card.style.transform = card.style.boxShadow = '';
    var old = card.querySelector('.photo-splat');
    if (old) old.remove();
    started = false;
    (function retry() {
      if (document.hidden) {
        document.addEventListener('visibilitychange', function f() {
          document.removeEventListener('visibilitychange', f); retry();
        });
      } else setTimeout(load, 300);
    })();
  }
  function onIntent(e) { if (card.contains(e.target)) load(); }
  // Load once the page has settled (the data is ~1.8 MB), or right away if the visitor reaches
  // for the photo. Don't wait on slow videos or fonts: start after 5 s at the latest. With data
  // saver on, only load on that intent.
  window.addEventListener('pointerover', onIntent, true);
  var save = navigator.connection && navigator.connection.saveData;
  if (!save) {
    var settle = function () {
      var idle = window.requestIdleCallback || function (cb) { setTimeout(cb, 600); };
      idle(load, { timeout: 2500 });
    };
    if (document.readyState === 'complete') settle();
    else window.addEventListener('load', settle);
    setTimeout(load, 5000);
  }
})();
