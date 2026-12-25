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
   * - 緩衝 3 段、落後超過 6 秒時以最高 1.2 倍速追上，避免掉出直播範圍
   * - 連線失誤立即重試（間隔逐步拉長），影像解碼錯誤自動修復
   * - 每秒檢查是否卡住：4 秒回報「重新連線中」、6 秒跳回直播最新位置、15 秒整條重建
   * onState('loading' | 'playing' | 'recovering')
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
  function playHls(video, url, opts) {
    const o = Object.assign({ onState: () => {} }, opts || {});
    let hls = null, dead = false, netRetry = 0, lastMediaErr = 0, lastT = -1, stuckSince = 0, rebuildT = 0, cur = '';
    const state = s => { if (!dead && s !== cur) { cur = s; try { o.onState(s); } catch (e) {} } };
    const clean = () => { if (hls) { try { hls.destroy(); } catch (e) {} hls = null; } };
    const rebuild = ms => { state('recovering'); clearTimeout(rebuildT); rebuildT = setTimeout(() => { if (!dead) build(); }, ms); };
    function build() {
      clean(); lastT = -1; stuckSince = 0;
      if (cur !== 'recovering') state('loading');
      const useHlsJs = window.Hls && Hls.isSupported() && !/\.(mp4|webm)(\?|$)/i.test(url);
      if (useHlsJs) {
        hls = new Hls(HLS_CFG);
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
      const t = video.currentTime;
      if (t !== lastT) { lastT = t; stuckSince = 0; if (video.readyState >= 3 && t > 0) state('playing'); return; }
      if (!stuckSince) { stuckSince = Date.now(); return; }
      const s = (Date.now() - stuckSince) / 1000;
      if (s >= 4) state('recovering');
      if (s >= 6 && s < 7 && hls) { const p = hls.liveSyncPosition; if (p && isFinite(p)) { try { video.currentTime = p; } catch (e) {} } hls.startLoad(); }
      if (s >= 15) { stuckSince = 0; build(); }
    }, 1000);
    build();
    return {
      destroy() {
        dead = true; clearInterval(wd); clearTimeout(rebuildT); video.removeEventListener('error', onErr); clean();
        try { video.pause(); video.removeAttribute('src'); video.load(); } catch (e) {}
      }
    };
  }
  window.SPMedia = { parseYouTube, kind, embedUrl, mountYouTube, playHls, HLS_CFG };
})();
