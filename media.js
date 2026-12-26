/* 影像來源判斷與 YouTube 嵌入（首頁、點位地圖、攝影機牆共用）
 * 支援的 YouTube 網址：
 *   https://www.youtube.com/live/影片ID、watch?v=影片ID、youtu.be/影片ID、embed/影片ID、shorts/影片ID
 *   https://www.youtube.com/channel/頻道ID/live（頻道目前的直播）
 * YouTube 影像由 YouTube 播放器播放；若影片本身是 360 度影片，YouTube 播放器可直接拖曳旋轉。
 */
(function () {
  'use strict';
  function parseYouTube(url) {
    let u;
    try { u = new URL(String(url).trim()); } catch (e) { return null; }
    const host = u.hostname.replace(/^www\.|^m\./, '');
    if (!/^(youtube\.com|youtu\.be|youtube-nocookie\.com|music\.youtube\.com)$/.test(host)) return null;
    const idOk = s => /^[A-Za-z0-9_-]{11}$/.test(s || '') ? s : null;
    if (host === 'youtu.be') { const id = idOk(u.pathname.split('/')[1]); return id ? { id } : { bad: true }; }
    const seg = u.pathname.split('/').filter(Boolean);
    if (u.searchParams.get('v')) { const id = idOk(u.searchParams.get('v')); return id ? { id } : { bad: true }; }
    if (['live', 'embed', 'shorts', 'v'].includes(seg[0]) && seg[1] && seg[1] !== 'live_stream') { const id = idOk(seg[1]); return id ? { id } : { bad: true }; }
    if (seg[0] === 'embed' && seg[1] === 'live_stream' && u.searchParams.get('channel')) return { channel: u.searchParams.get('channel') };
    if (seg[0] === 'channel' && /^UC[A-Za-z0-9_-]{22}$/.test(seg[1] || '')) return { channel: seg[1] };
    return { bad: true };   // 例如 @帳號/live：無法在瀏覽器端換算，請改貼影片網址
  }
  function kind(url) {
    const s = String(url || '').trim();
    if (!s) return 'empty';
    if (parseYouTube(s)) return 'youtube';
    if (/^rtsp:/i.test(s)) return 'rtsp';
    if (!/^https?:\/\//i.test(s)) return 'invalid';
    if (/^http:/i.test(s)) return 'http';
    return 'stream';
  }
  function embedUrl(yt, opts) {
    const o = Object.assign({ mute: true, controls: true }, opts || {});
    const q = `autoplay=1&mute=${o.mute ? 1 : 0}&playsinline=1&rel=0&modestbranding=1&controls=${o.controls ? 1 : 0}`;
    return yt.channel ? `https://www.youtube-nocookie.com/embed/live_stream?channel=${encodeURIComponent(yt.channel)}&${q}`
                      : `https://www.youtube-nocookie.com/embed/${yt.id}?${q}`;
  }
  /* 在容器中放入 YouTube 播放器（插在 before 之前，讓既有的浮動文字仍在上層） */
  function mountYouTube(box, url, before, opts) {
    const yt = parseYouTube(url);
    if (!yt || yt.bad) return null;
    const f = document.createElement('iframe');
    f.className = 'yt-frame';
    f.src = embedUrl(yt, opts);
    f.title = 'YouTube 影像';
    f.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen; gyroscope; accelerometer';
    f.allowFullscreen = true;
    f.referrerPolicy = 'strict-origin-when-cross-origin';
    f.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;border:0;background:#000';
    if (before && before.parentNode === box) box.insertBefore(f, before); else box.appendChild(f);
    return f;
  }
  /* ===== 穩定播放 HLS 串流 =====
   * 針對「1 秒分段、清單只保留數秒」的短直播調整：
   * - 緩衝 3 段、落後超過 6 段時跳回較新的位置，避免掉出直播範圍
   * - 連線失誤立即重試（間隔逐步拉長），影像解碼錯誤自動修復
   * - 每秒檢查是否卡住：4 秒回報「重新連線中」、6 秒跳回直播最新位置、15 秒整條重建
   * onState('loading' | 'buffering' | 'playing' | 'recovering')
   *
   * 播放緩衝（「攝影機牆」設定，存在 sp-wall 的 buffer，單位秒，0＝自動；首頁、點位地圖、攝影機牆共用）：
   * 直播清單只保留約 7 秒，光調整 hls.js 參數得不到更長的緩衝，所以先停在第一個畫面，
   * 等下載的影像累積到指定秒數才開始播放；之後中斷時間短於緩衝就不會停頓，代價是畫面比現場慢。
   */
  const HLS_CFG = {
    enableWorker: true, lowLatencyMode: false,
    liveSyncDurationCount: 3, liveMaxLatencyDurationCount: 6, maxLiveSyncPlaybackRate: 1.2,
    maxBufferLength: 8, maxMaxBufferLength: 12, backBufferLength: 10,
    manifestLoadingMaxRetry: 6, manifestLoadingRetryDelay: 500, manifestLoadingMaxRetryTimeout: 8000,
    levelLoadingMaxRetry: 6, levelLoadingRetryDelay: 500, levelLoadingMaxRetryTimeout: 8000,
    fragLoadingMaxRetry: 6, fragLoadingRetryDelay: 500, fragLoadingMaxRetryTimeout: 8000,
    nudgeMaxRetry: 10
  };
  const BUFFER_MAX = 30;
  function bufferSec() {
    try { const n = Number((JSON.parse(localStorage.getItem('sp-wall')) || {}).buffer); return n > 0 ? Math.min(BUFFER_MAX, n) : 0; } catch (e) { return 0; }
  }
  function hlsCfg(sec) {
    if (!sec) return HLS_CFG;
    // 從最新位置前 4 秒開始下載（太靠近清單開頭的片段很快就過期），再由 playHls 累積到指定秒數
    const c = Object.assign({}, HLS_CFG, { liveSyncDuration: 4, liveMaxLatencyDuration: sec + 60, maxBufferLength: sec + 30, maxMaxBufferLength: sec + 40 });   // 下載落後時先播完已緩衝的影像，不急著跳到最新位置
    delete c.liveSyncDurationCount; delete c.liveMaxLatencyDurationCount;   // hls.js 不允許兩種寫法並用
    return c;
  }
  /* 有設定緩衝時，清單上的新片段最多 4 個同時下載（hls.js 一次只下載一個，單一連線速度低於影像流量時會一直落後） */
  function preloader(onBytes) {
    const jobs = new Map(), seen = new Set(); let running = 0, dead = false, from = null, latest = []; const queue = [];
    async function get(j) {
      let t = 0; const alive = () => { clearTimeout(t); t = setTimeout(() => j.ctl.abort(), 8000); };   // 8 秒完全沒收到資料才放棄；慢但有進度就繼續
      try {
        alive();
        const r = await fetch(j.url, { signal: j.ctl.signal }); if (!r.ok) throw new Error('HTTP ' + r.status);
        const rd = r.body.getReader(), parts = []; let n = 0;
        for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); n += value.length; alive(); onBytes(); }
        const out = new Uint8Array(n); let p = 0; for (const x of parts) { out.set(x, p); p += x.length; }
        return out.buffer;
      } finally { clearTimeout(t); }
    }
    const next = () => {
      while (!dead && running < 4 && queue.length) {
        const j = queue.shift(); running++;
        get(j).then(j.ok, j.fail).finally(() => { running--; next(); });
      }
    };
    const add = urls => {
      for (const url of urls) {
        if (seen.has(url)) continue;
        seen.add(url);
        const j = { url, ctl: new AbortController() };
        j.done = new Promise((ok, fail) => { j.ok = ok; j.fail = fail; }); j.done.catch(() => {});
        jobs.set(url, j); queue.push(j);
      }
      for (const k of jobs.keys()) { if (jobs.size <= 60) break; jobs.delete(k); }   // 只留最近的片段
      for (const k of seen) { if (seen.size <= 200) break; seen.delete(k); }
      next();
    };
    const ahead = () => { if (from !== null) add(latest.filter(f => f.sn > from).map(f => f.url)); };   // 只下載開始位置之後的片段
    const list = frags => { latest = frags; ahead(); };
    class Loader extends Hls.DefaultConfig.loader {
      load(context, config, cb) {
        if (!context.rangeEnd) { if (context.frag && (from === null || context.frag.sn > from)) from = context.frag.sn; add([context.url]); ahead(); }
        const j = context.rangeEnd ? null : jobs.get(context.url);
        if (!j) { super.load(context, config, cb); return; }
        const t0 = performance.now();
        j.done.then(data => {
          jobs.delete(context.url); if (this.gone) return;
          const st = this.stats, now = performance.now();
          st.loading.start = t0; st.loading.first = st.loading.end = Math.max(now, t0 + 1); st.loaded = st.total = data.byteLength;
          cb.onSuccess({ url: context.url, data, code: 200 }, st, context, null);
        }, () => { jobs.delete(context.url); if (!this.gone) super.load(context, config, cb); });
      }
      abort() { this.gone = true; super.abort(); }
      destroy() { this.gone = true; super.destroy(); }
    }
    return { Loader, list, stop() { dead = true; for (const j of jobs.values()) j.ctl.abort(); jobs.clear(); queue.length = 0; } };
  }
  function playHls(video, url, opts) {
    const o = Object.assign({ onState: () => {} }, opts || {});
    let hls = null, dead = false, netRetry = 0, lastMediaErr = 0, lastT = -1, stuckSince = 0, rebuildT = 0, cur = '';
    let sec = 0, hold = false, holdMax = 0, grewAt = 0;   // 緩衝秒數、是否正在累積緩衝
    const ahead = () => { const b = video.buffered, t = video.currentTime; for (let i = 0; i < b.length; i++) if (t >= b.start(i) - 0.5 && t < b.end(i)) return b.end(i) - t; return 0; };
    const setHold = on => { hold = on; holdMax = 0; grewAt = Date.now(); video.playbackRate = on ? 0 : 1; };
    const state = s => { if (!dead && s !== cur) { cur = s; try { o.onState(s); } catch (e) {} } };
    let pre = null;
    const clean = () => { if (pre) { pre.stop(); pre = null; } if (hls) { try { hls.destroy(); } catch (e) {} hls = null; } };
    const rebuild = ms => { state('recovering'); clearTimeout(rebuildT); rebuildT = setTimeout(() => { if (!dead) build(); }, ms); };
    function build() {
      clean(); lastT = -1; stuckSince = 0; sec = bufferSec(); setHold(false);
      if (cur !== 'recovering') state('loading');
      const useHlsJs = window.Hls && Hls.isSupported() && !/\.(mp4|webm)(\?|$)/i.test(url);
      if (useHlsJs) {
        if (sec) {
          pre = preloader(() => { grewAt = Date.now(); }); const p = pre; setHold(true);
          hls = new Hls(Object.assign(hlsCfg(sec), { fLoader: p.Loader }));
          hls.on(Hls.Events.LEVEL_LOADED, (_, d) => { if (d.details.live) p.list(d.details.fragments); });
        } else hls = new Hls(HLS_CFG);
        hls.loadSource(url); hls.attachMedia(video);
        hls.on(Hls.Events.MANIFEST_PARSED, () => video.play().catch(() => {}));
        hls.on(Hls.Events.FRAG_BUFFERED, () => { netRetry = 0; });
        hls.on(Hls.Events.ERROR, (_, d) => {
          if (!d.fatal) return;
          if (d.type === Hls.ErrorTypes.NETWORK_ERROR) {
            netRetry++;
            if (netRetry <= 6) { if (netRetry > 2) state('recovering'); setTimeout(() => { if (hls && !dead) hls.startLoad(); }, Math.min(8000, 500 * 2 ** (netRetry - 1))); }
            else { netRetry = 0; rebuild(3000); }
          } else if (d.type === Hls.ErrorTypes.MEDIA_ERROR) {
            const now = Date.now(); if (now - lastMediaErr < 3000) { try { hls.swapAudioCodec(); } catch (e) {} }
            lastMediaErr = now; hls.recoverMediaError();
          } else rebuild(2000);
        });
      } else {
        video.src = url; video.play().catch(() => {});
      }
    }
    const onErr = () => { if (!hls && !dead) rebuild(3000); };
    video.addEventListener('error', onErr);
    const wd = setInterval(() => {   // 卡住偵測
      if (dead) return;
      if (video.paused && video.readyState >= 2) video.play().catch(() => {});
      if (hold) {   // 累積緩衝中：夠了就開始播放；超過 10 秒沒收到任何資料才當成斷線處理
        const now = Date.now(), b = video.buffered; let a = ahead();
        if (b.length > 1 && b.end(b.length - 1) - b.start(b.length - 1) > a) { video.currentTime = b.start(b.length - 1) + 0.05; a = ahead(); }   // 中間缺片段：從後面連續的影像開始累積
        if (a > holdMax + 0.2) { holdMax = a; grewAt = now; }
        if (a >= sec - 1) setHold(false);
        else if (now - grewAt < 10000) { video.playbackRate = 0; if (a > 0) state('buffering'); return; }
        else { setHold(false); if (a < 1) { build(); state('recovering'); return; } }
      }
      const t = video.currentTime;
      if (t !== lastT) { lastT = t; stuckSince = 0; if (video.readyState >= 3 && t > 0) state('playing'); return; }
      if (!stuckSince) { stuckSince = Date.now(); return; }
      if (sec && hls && ahead() < 1) { stuckSince = 0; state('buffering'); setHold(true); return; }   // 緩衝用完，重新累積
      const s = (Date.now() - stuckSince) / 1000;
      if (s >= 4) state('recovering');
      if (s >= 6 && s < 7 && hls) { const p = hls.liveSyncPosition; if (p && isFinite(p)) { try { video.currentTime = p; } catch (e) {} } hls.startLoad(); }
      if (s >= 15) { stuckSince = 0; build(); }
    }, 1000);
    const onStore = e => { if (e.key === 'sp-wall' && !dead && bufferSec() !== sec) build(); };   // 在設定頁改了緩衝，播放中的影像立即套用
    addEventListener('storage', onStore);
    build();
    return {
      destroy() {
        dead = true; removeEventListener('storage', onStore); video.playbackRate = 1; clearInterval(wd); clearTimeout(rebuildT); video.removeEventListener('error', onErr); clean();
        try { video.pause(); video.removeAttribute('src'); video.load(); } catch (e) {}
      }
    };
  }
  window.SPMedia = { parseYouTube, kind, embedUrl, mountYouTube, playHls, HLS_CFG, bufferSec };
})();
