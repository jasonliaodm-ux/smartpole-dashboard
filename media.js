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
  window.SPMedia = { parseYouTube, kind, embedUrl, mountYouTube };
})();
