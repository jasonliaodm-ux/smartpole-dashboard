/* 360 度影像播放元件（首頁、點位地圖、攝影機牆共用）
 * 把等距長方投影（equirectangular，寬:高 = 2:1）的 360 度影像還原成可旋轉的環景視角。
 *   mode 'sphere'：WebGL 球面透視投影，畫面不變形
 *   mode 'scroll'：2D 平面環景捲動，較省資源；WebGL 無法使用時自動改用
 * 自動辨識：detect 'auto'（預設）時，影像寬高比約 2:1 才以 360 度播放，否則維持一般畫面；'force' 一律以 360 度播放。
 * 用法：const pano = Pano360.create(容器, video, { mode, speed, dir, fov, detect, onDetect(is360) });
 * 共用串流（攝影機牆）：external: true（影片不在容器內，由多格共用）、before: 插在哪個元素之前、
 *   flat: 'cover'|'contain'（不是 360 度時，以一般畫面畫在畫布上）、yaw: 起始角度、sync: true（各格旋轉對齊同一時鐘）
 *       pano.set({ speed: 20 });  pano.destroy();
 */
(function () {
  'use strict';
  const VS = 'attribute vec2 p;varying vec2 uv;void main(){uv=p*.5+.5;gl_Position=vec4(p,0.,1.);}';
  const FS = [
    'precision mediump float;varying vec2 uv;uniform sampler2D t;uniform float yaw,pitch,f,aspect;',
    'const float PI=3.14159265;',
    'void main(){',
    ' vec2 q=uv*2.-1.;q.x*=aspect;',
    ' vec3 d=normalize(vec3(q.x,q.y,-f));',
    ' float cp=cos(pitch),sp=sin(pitch);d=vec3(d.x,d.y*cp+d.z*sp,-d.y*sp+d.z*cp);',
    ' float cy=cos(yaw),sy=sin(yaw);d=vec3(d.x*cy-d.z*sy,d.y,d.x*sy+d.z*cy);',
    ' float lon=atan(d.x,-d.z),lat=asin(clamp(d.y,-1.,1.));',
    ' gl_FragColor=texture2D(t,vec2(fract(lon/(2.*PI)+.5),.5-lat/PI));',
    '}'].join('\n');
  const looks360 = v => !!(v && v.videoWidth && v.videoHeight && Math.abs(v.videoWidth / v.videoHeight - 2) < 0.08);
  let liveSphere = 0;                 // 瀏覽器同時可用的 WebGL 數量有限（約 16 個）
  const MAX_SPHERE = 12;

  function initGL(cv) {
    const gl = cv.getContext('webgl', { antialias: false, alpha: false, preserveDrawingBuffer: false }) || cv.getContext('experimental-webgl');
    if (!gl) return null;
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
    const pr = gl.createProgram();
    gl.attachShader(pr, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, FS)); gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error('link failed');
    gl.useProgram(pr);
    const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(pr, 'p'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    const u = n => gl.getUniformLocation(pr, n);
    return { gl, uYaw: u('yaw'), uPitch: u('pitch'), uF: u('f'), uAspect: u('aspect') };
  }

  function create(box, video, opts) {
    const o = Object.assign({ mode: 'sphere', speed: 10, dir: 1, fov: 90, pitch: 0, maxWidth: 1600, detect: 'auto', onDetect: null,
      external: false, before: null, flat: null, yaw: 0, sync: false }, opts || {});
    let active = null, ready = false, flatCtx = null, synced = false;
    // 只在影片有新畫面時才重新上傳／重畫（影片 15 fps、畫面 60 fps 時可省下約 3/4 的傳輸量）
    let frameDirty = true, lastVT = -1, flatSize = '';
    const hasRVFC = typeof video.requestVideoFrameCallback === 'function';
    if (hasRVFC) { const onFrame = () => { if (dead) return; frameDirty = true; video.requestVideoFrameCallback(onFrame); }; video.requestVideoFrameCallback(onFrame); }
    const takeFrame = () => { const t = video.currentTime; const n = hasRVFC ? frameDirty : t !== lastVT; frameDirty = false; lastVT = t; return n; };   // active：目前是否以 360 度顯示（null 為尚未判斷）
    let yaw = +o.yaw || 0, pitch = o.pitch, fov = o.fov, raf = 0, last = 0, holdUntil = 0, drag = null, dead = false;
    const cv = document.createElement('canvas');
    cv.className = 'pano360';
    cv.setAttribute('role', 'img');
    cv.setAttribute('aria-label', '360 度環景影像，可拖曳改變視角');
    cv.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;cursor:grab;touch-action:none;background:#000';
    if (o.before && o.before.parentNode === box) box.insertBefore(cv, o.before);
    else if (video.parentNode === box) box.insertBefore(cv, video.nextSibling); else box.appendChild(cv);   // 疊在影片上、其他浮動資訊之下
    cv.style.display = 'none';        // 判斷出是 360 度影像前，先顯示原始畫面
    let g = null, ctx = null, isSphere = false;

    let cvRef = cv;
    function freshCanvas() { const f = cvRef.cloneNode(); cvRef.replaceWith(f); cvRef = f; bind(f); }
    function useScroll() {
      if (isSphere) liveSphere--;
      isSphere = false; g = null;
      freshCanvas(); ctx = cvRef.getContext('2d');
    }
    function setup() {
      ctx = null;
      if (o.mode === 'sphere' && liveSphere < MAX_SPHERE) {
        try { g = initGL(cvRef); } catch (e) { g = null; }
        if (g) { isSphere = true; liveSphere++; cvRef.addEventListener('webglcontextlost', e => { e.preventDefault(); useScroll(); }); return; }
      }
      ctx = cvRef.getContext('2d');
      if (!ctx) { freshCanvas(); ctx = cvRef.getContext('2d'); }
    }

    function size() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(2, Math.min(o.maxWidth, Math.round(cvRef.clientWidth * dpr))), h = Math.max(2, Math.round(w * cvRef.clientHeight / Math.max(1, cvRef.clientWidth)));
      if (cvRef.width !== w || cvRef.height !== h) { cvRef.width = w; cvRef.height = h; }
      return [w, h];
    }

    function draw(now) {
      if (dead) return;
      raf = requestAnimationFrame(draw);
      const dt = last ? Math.min(0.1, (now - last) / 1000) : 0; last = now;
      if (o.sync && !synced) { yaw = (+o.yaw || 0) + o.speed * o.dir * now / 1000; synced = true; }   // 各格以同一時鐘起算，同速同起始角度即畫面一致
      if (!drag && now > holdUntil && !document.hidden) yaw += (o.speed * o.dir) * dt;
      yaw = ((yaw % 360) + 360) % 360;
      if (video.readyState < 2 || !video.videoWidth) return;
      if (active === null) decide();
      if (!active) { if (o.flat && flatCtx) drawFlat(); return; }
      const [w, h] = size();
      const fresh = takeFrame();
      if (isSphere) {
        const { gl } = g;
        if (fresh || !g.hasTex) {
          try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, video); g.hasTex = true; }
          catch (e) { useScroll(); return; }
        }   // 影像來源未開放跨網域讀取時，WebGL 無法使用，改用平面捲動
        gl.viewport(0, 0, w, h);
        gl.uniform1f(g.uYaw, yaw * Math.PI / 180); gl.uniform1f(g.uPitch, pitch * Math.PI / 180);
        gl.uniform1f(g.uF, 1 / Math.tan(fov * Math.PI / 360)); gl.uniform1f(g.uAspect, w / h);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      } else if (ctx) {
        const vw = video.videoWidth, vh = video.videoHeight;
        const hdeg = Math.min(360, 2 * Math.atan((w / h) * Math.tan(fov * Math.PI / 360)) * 180 / Math.PI);
        let sw = vw * hdeg / 360, sh = sw * h / w;   // 依視角取出一段環景
        if (sh > vh) { sh = vh; sw = sh * w / h; }
        const cy = vh / 2 + (pitch / 90) * (vh / 2), sy = Math.max(0, Math.min(vh - sh, cy - sh / 2));
        let sx = (yaw / 360) * vw - sw / 2; sx = ((sx % vw) + vw) % vw;
        const first = Math.min(sw, vw - sx);
        ctx.drawImage(video, sx, sy, first, sh, 0, 0, w * first / sw, h);
        if (first < sw) ctx.drawImage(video, 0, sy, sw - first, sh, w * first / sw, 0, w * (sw - first) / sw, h);
      }
    }

    function drawFlat() {   // 一般畫面：依 cover／contain 畫到畫布（共用串流時用）
      const [w, h] = size(), vw = video.videoWidth, vh = video.videoHeight;
      const key = w + 'x' + h;
      if (!takeFrame() && key === flatSize) return;   // 沒有新畫面、大小也沒變，就不重畫
      flatSize = key;
      const k = o.flat === 'contain' ? Math.min(w / vw, h / vh) : Math.max(w / vw, h / vh);
      const dw = vw * k, dh = vh * k;
      flatCtx.fillStyle = '#000'; flatCtx.fillRect(0, 0, w, h);
      flatCtx.drawImage(video, (w - dw) / 2, (h - dh) / 2, dw, dh);
    }
    function releaseGL() {
      if (isSphere) { liveSphere--; const ext = g && g.gl.getExtension('WEBGL_lose_context'); if (ext) ext.loseContext(); }
      isSphere = false; g = null; ctx = null; ready = false;
    }
    function bind(c) {
      c.addEventListener('pointerdown', e => { drag = { x: e.clientX, y: e.clientY, yaw, pitch }; c.setPointerCapture(e.pointerId); c.style.cursor = 'grabbing'; });
      c.addEventListener('pointermove', e => {
        if (!drag) return;
        const k = fov / Math.max(1, c.clientWidth);
        yaw = drag.yaw - (e.clientX - drag.x) * k;
        pitch = Math.max(-80, Math.min(80, drag.pitch - (e.clientY - drag.y) * k));
      });
      const up = () => { if (drag) { drag = null; holdUntil = performance.now() + 3000; c.style.cursor = 'grab'; } };
      c.addEventListener('pointerup', up); c.addEventListener('pointercancel', up);
      c.addEventListener('wheel', e => { e.preventDefault(); fov = Math.max(40, Math.min(120, fov + Math.sign(e.deltaY) * 5)); holdUntil = performance.now() + 3000; }, { passive: false });
    }
    function decide() {
      if (!video.videoWidth) return;
      const is = o.detect !== 'off' && (o.detect === 'force' || looks360(video));
      if (is === active) return;
      active = is;
      if (is && !ready) { if (flatCtx) { freshCanvas(); flatCtx = null; } setup(); ready = true; }
      if (!is && o.flat) { if (ready) { releaseGL(); freshCanvas(); } flatCtx = cvRef.getContext('2d'); }
      cvRef.style.display = is || o.flat ? 'block' : 'none';
      cvRef.style.cursor = is ? 'grab' : 'default';
      if (!o.external) video.style.opacity = is ? '0' : '';   // 影片仍在播放，只是改由畫布顯示（隱藏 display 會停止解碼）
      if (o.onDetect) try { o.onDetect(is); } catch (e) {}
    }
    const onResize = () => { if (active !== null) { const was = active; active = null; decide(); if (active === null) active = was; } };
    video.addEventListener('resize', onResize);   // 串流中途換解析度時重新判斷
    bind(cv);
    raf = requestAnimationFrame(draw);
    if (video.videoWidth) decide();

    return {
      get mode() { return isSphere ? 'sphere' : 'scroll'; },
      get is360() { return !!active; },
      get yaw() { return yaw; },
      set(n) {
        const modeChanged = n.mode && n.mode !== o.mode;
        Object.assign(o, n);
        if (n.fov != null) fov = n.fov;
        if (n.yaw != null) synced = false;
        if (n.pitch != null) pitch = n.pitch;
        if (n.detect && active !== null) { active = null; decide(); }
        if (modeChanged && ready) {
          if (isSphere) { liveSphere--; const ext = g && g.gl.getExtension('WEBGL_lose_context'); if (ext) ext.loseContext(); }
          isSphere = false; g = null; freshCanvas(); setup();
        }
      },
      destroy() {
        dead = true; cancelAnimationFrame(raf); video.removeEventListener('resize', onResize);
        if (o.external) { if (isSphere) { liveSphere--; const ext = g && g.gl.getExtension('WEBGL_lose_context'); if (ext) ext.loseContext(); } cvRef.remove(); return; }
        if (isSphere) { liveSphere--; const ext = g && g.gl.getExtension('WEBGL_lose_context'); if (ext) ext.loseContext(); }
        cvRef.remove(); video.style.opacity = '';
      }
    };
  }

  window.Pano360 = { create, looks360, MAX_SPHERE };
})();
