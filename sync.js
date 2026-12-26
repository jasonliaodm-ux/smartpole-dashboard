/* 全站設定雲端同步（管理員一組設定，所有人套用）
 * - 開啟頁面時讀取雲端設定；雲端版本比這台裝置新，就套用後重新整理一次
 * - 開著的頁面（例如掛在電視上的攝影機牆）每 60 秒檢查一次，有更新就自動套用
 * - 管理員登入後，各頁面的設定一儲存就自動上傳；第一次登入且雲端還沒有設定時，把這台裝置的設定上傳成全站版本
 * - 未登入時修改設定，只存在這台裝置，並提醒登入
 * 這個檔案必須在各頁面主要程式之前載入。
 */
(function () {
  'use strict';
  const API = 'https://smartpole-proxy.jasonliao-dm.workers.dev/api';
  const KEYS = ['sp-settings', 'sp-device', 'sp-points', 'sp-meta', 'sp-mapcfg', 'sp-gmaps-key', 'sp-wall'];
  const META = 'sp-cloud';          // { rev, token, user, exp }
  const POLL_MS = 60000, PUSH_DELAY = 1200;

  let ls;
  try { ls = window.localStorage; ls.getItem(META); } catch (e) { return; }   // 無法使用儲存空間（例如隱私模式限制）就不同步
  const rawSet = Storage.prototype.setItem, rawRemove = Storage.prototype.removeItem;
  const readMeta = () => { try { return JSON.parse(ls.getItem(META)) || {}; } catch (e) { return {}; } };
  const writeMeta = m => rawSet.call(ls, META, JSON.stringify(m));
  let meta = readMeta();
  if (meta.exp && meta.exp < Date.now()) { delete meta.token; delete meta.user; delete meta.exp; writeMeta(meta); }

  const listeners = new Set();
  const S = { state: 'idle', msg: '', updatedAt: null };   // idle | loading | synced | pending | saving | error | local | offline
  function setState(st, msg) {
    S.state = st; S.msg = msg || '';
    for (const f of listeners) { try { f(api); } catch (e) {} }
    badge();
  }
  const loggedIn = () => !!(meta.token && meta.exp > Date.now());

  async function call(path, opt) {
    opt = opt || {};
    const headers = { 'Content-Type': 'application/json' };
    if (opt.auth && meta.token) headers.Authorization = 'Bearer ' + meta.token;
    const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), opt.timeout || 15000);
    try {
      const r = await fetch(API + path, { method: opt.method || 'GET', headers, body: opt.body ? JSON.stringify(opt.body) : undefined, cache: 'no-store', signal: ctl.signal });
      let j = null; try { j = await r.json(); } catch (e) {}
      if (!r.ok) { const err = new Error((j && j.error) || ('HTTP ' + r.status)); err.status = r.status; throw err; }
      return j;
    } finally { clearTimeout(to); }
  }

  // ---- 本機寫入攔截：設定一儲存就排入上傳 ----
  let applying = false, ready = false, warned = false;
  const dirty = new Set(); let pushTimer = 0;
  Storage.prototype.setItem = function (k, v) {
    const watch = this === ls && !applying && KEYS.includes(k);
    const same = watch && this.getItem(k) === String(v);   // 內容沒變（例如頁面載入時重存一次）就不算修改
    rawSet.call(this, k, v);
    if (watch && !same) changed(k);
  };
  Storage.prototype.removeItem = function (k) {
    const watch = this === ls && !applying && KEYS.includes(k) && this.getItem(k) != null;
    rawRemove.call(this, k);
    if (watch) changed(k);
  };
  function changed(k) {
    if (!loggedIn()) {
      setState('local', '尚未登入管理員：變更只存在這台裝置');
      if (!warned) { warned = true; toast('尚未登入管理員，這次的變更只存在這台裝置。要套用到全站，請到首頁「設定」登入管理員帳號。', 7000); }
      return;
    }
    dirty.add(k);
    setState('pending', '等待上傳…');
    if (ready) schedulePush();
  }
  function schedulePush(ms) { clearTimeout(pushTimer); pushTimer = setTimeout(push, ms == null ? PUSH_DELAY : ms); }

  async function push() {
    if (!dirty.size || !loggedIn()) return;
    const keys = [...dirty]; dirty.clear();
    const set = {}, del = [];
    for (const k of keys) { const v = ls.getItem(k); if (v == null) del.push(k); else set[k] = v; }
    setState('saving', '上傳中…');
    try {
      const r = await call('/config', { method: 'PUT', auth: true, body: { set, del } });
      const someoneElse = (meta.rev || 0) !== r.prevRev;
      meta.rev = r.rev; writeMeta(meta); S.updatedAt = r.updatedAt;
      if (someoneElse) {   // 其他裝置也改過：把對方改的項目一併套用到這台（自己剛改的保留）
        apply(r.data, new Set([...keys, ...dirty]));
        toast('其他裝置剛才也修改過設定，已合併。重新整理頁面後會顯示合併結果。', 6000);
      }
      setState(dirty.size ? 'pending' : 'synced', '已同步到雲端');
      if (dirty.size) schedulePush();
    } catch (e) {
      for (const k of keys) dirty.add(k);
      if (e.status === 401) { logoutLocal(); setState('local', '登入已失效，請重新登入'); toast('管理員登入已失效，請到首頁「設定」重新登入；剛才的變更先保留在這台裝置。', 8000); return; }
      setState('error', '上傳失敗，稍後自動重試（' + e.message + '）');
      schedulePush(10000);
    }
  }

  // 雲端設定寫回本機（skip：保留這台裝置剛修改、尚未上傳的項目）
  function apply(data, skip) {
    applying = true;
    try {
      for (const k of KEYS) {
        if (skip && skip.has(k)) continue;
        if (Object.prototype.hasOwnProperty.call(data || {}, k)) rawSet.call(ls, k, data[k]);
        else rawRemove.call(ls, k);
      }
    } finally { applying = false; }
  }
  function uploadAll() {
    for (const k of KEYS) if (ls.getItem(k) != null) dirty.add(k);
    return push();
  }

  // ---- 讀取雲端設定 ----
  async function pull(first) {
    if (dirty.size) return;   // 還有變更沒上傳，先不覆蓋
    let c;
    try { c = await call('/config', { timeout: first ? 8000 : 15000 }); }
    catch (e) { if (first) setState('offline', '暫時無法連線雲端，使用這台裝置上次的設定'); return; }
    S.updatedAt = c.updatedAt;
    if (!c.rev) {   // 雲端還沒有任何設定
      if (loggedIn()) { await uploadAll(); }
      else setState('idle', '雲端尚無全站設定');
      return;
    }
    if (c.rev === meta.rev) { setState(loggedIn() ? 'synced' : 'idle', loggedIn() ? '已同步到雲端' : '已套用全站設定'); return; }
    if (dirty.size) return;
    apply(c.data);
    meta.rev = c.rev; writeMeta(meta);
    // 頁面已用舊設定畫好，重新整理一次套用（避免無限重新整理：同一版本只重整一次）
    const guard = 'sp-cloud-reload';
    let last = null; try { last = sessionStorage.getItem(guard); } catch (e) {}
    if (String(last) !== String(c.rev)) {
      try { sessionStorage.setItem(guard, String(c.rev)); } catch (e) {}
      location.reload();
      return;
    }
    setState(loggedIn() ? 'synced' : 'idle', '已套用全站設定');
  }

  // ---- 登入／登出 ----
  async function login(user, pass) {
    const r = await call('/login', { method: 'POST', body: { user, pass } });
    meta.token = r.token; meta.exp = r.exp; meta.user = r.user; writeMeta(meta);
    warned = false;
    // 第一次登入：雲端沒設定 → 上傳這台裝置的設定；雲端已有 → 套用雲端版本
    const c = await call('/config');
    if (!c.rev) { await uploadAll(); return { uploaded: true }; }
    if (c.rev !== meta.rev) { apply(c.data); meta.rev = c.rev; writeMeta(meta); setState('synced', '已同步到雲端'); return { applied: true }; }
    setState('synced', '已同步到雲端');
    return {};
  }
  function logoutLocal() { delete meta.token; delete meta.exp; delete meta.user; writeMeta(meta); }
  function logout() { logoutLocal(); dirty.clear(); setState('idle', '已登出'); }

  // ---- 小型狀態提示（右下角，幾秒後自動消失；失敗時保留） ----
  let tEl = null, tTimer = 0;
  function toast(text, ms) {
    if (!document.body) { addEventListener('DOMContentLoaded', () => toast(text, ms)); return; }
    if (!tEl) {
      tEl = document.createElement('div');
      tEl.setAttribute('role', 'status');
      tEl.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483000;max-width:min(420px,calc(100vw - 32px));background:#13243A;color:#E8F1F8;border:1px solid #2A4560;border-radius:10px;padding:10px 14px;font:14px/1.5 "Noto Sans TC",sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.4);transition:opacity .3s;pointer-events:none';
      document.body.append(tEl);
    }
    tEl.style.bottom = document.body.classList.contains('fb-room') ? '72px' : '16px';   // 不蓋住「使用反饋」按鈕
    tEl.textContent = text; tEl.style.opacity = '1';
    clearTimeout(tTimer); if (ms !== 0) tTimer = setTimeout(() => { tEl.style.opacity = '0'; }, ms || 2500);
  }
  let lastBadge = '';
  function badge() {
    if (!loggedIn()) return;
    const key = S.state + S.msg;
    if (key === lastBadge) return; lastBadge = key;
    if (S.state === 'saving') toast('設定上傳中…', 0);
    else if (S.state === 'synced' && ready) toast('✓ 已同步到雲端，全站套用', 2200);
    else if (S.state === 'error') toast('⚠ ' + S.msg, 0);
  }

  // 離開頁面前還有變更沒上傳 → 盡量送出
  addEventListener('pagehide', () => {
    if (!dirty.size || !loggedIn()) return;
    const set = {}, del = [];
    for (const k of dirty) { const v = ls.getItem(k); if (v == null) del.push(k); else set[k] = v; }
    try { fetch(API + '/config', { method: 'PUT', keepalive: true, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + meta.token }, body: JSON.stringify({ set, del }) }); } catch (e) {}
  });
  // 其他分頁登入／登出時同步狀態
  addEventListener('storage', e => { if (e.key === META) { meta = readMeta(); setState(S.state, S.msg); } });

  const api = {
    get state() { return S.state; }, get msg() { return S.msg; }, get updatedAt() { return S.updatedAt; },
    get loggedIn() { return loggedIn(); }, get user() { return loggedIn() ? meta.user : null; },
    get pending() { return dirty.size; },
    login, logout, pull: () => pull(false), flush: () => { clearTimeout(pushTimer); return push(); },
    onChange(f) { listeners.add(f); return () => listeners.delete(f); },
    toast,
    request: (path, opt) => call(path, { ...opt, auth: true }),   // 以管理員身分呼叫雲端（使用反饋用）
  };
  window.SPSync = api;

  setState('loading', '讀取雲端設定…');
  pull(true).finally(() => {
    ready = true;
    if (dirty.size) schedulePush(0);
    if (loggedIn()) call('/me', { auth: true }).catch(e => { if (e.status === 401) { logoutLocal(); setState('local', '登入已失效，請重新登入'); } });
    setInterval(() => { if (document.visibilityState !== 'hidden' || /cameras\.html/.test(location.pathname)) pull(false); }, POLL_MS);
  });
})();
