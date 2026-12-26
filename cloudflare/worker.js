// 新竹市智慧桿：空品資料轉接＋全站設定雲端儲存（Cloudflare Workers）
//
// 1) 空品轉接：任何不是 /api/ 開頭的網址 → 代替瀏覽器讀空品 API，加上跨網域標頭（每 30 秒最多讀來源一次）
// 2) 全站設定：
//    GET  /api/config        公開讀取全站設定（所有訪客都套用這份）
//    POST /api/login         管理員登入，回傳登入憑證（30 天有效）
//    GET  /api/me            檢查登入憑證是否有效
//    PUT  /api/config        管理員寫入設定（只更新有送來的項目）
// 3) Google 地圖用量控管（全站合計，達免費額度的 90% 就停用）：
//    GET  /api/gmaps         查詢本月用量
//    POST /api/gmaps         載入 Google 地圖前先登記一次；allowed 為 false 時不可載入
// 4) 使用反饋（登入管理員才能讀寫；反饋人、時間、單號由這裡決定，不接受前端傳入）：
//    GET  /api/feedback?page=代號       這一頁的反饋；?all=1 為總覽
//    POST /api/feedback                 送出
//    PUT  /api/feedback/編號/content    本人編輯內容並重新提交（限待處理、討論中）
//    POST /api/feedback/編號/withdraw   撤回（只改狀態，不刪資料）
//    PUT  /api/feedback/編號            改狀態、處理說明、判斷理由、完成版本號
//    GET  /ai/feedback、POST /ai/feedback/單號   給 AI 批次處理用，憑 FEEDBACK_KEY，只能讀反饋、更新處理狀態
//
// 需要在 Cloudflare 後台設定：
//    KV 綁定      SP_KV       （存放設定）
//    環境變數     ADMIN_USER  管理員帳號（未設定時為 admin）
//    D1 綁定      SP_DB       （存放 Google 地圖用量與使用反饋；資料表會自動建立）
//    環境變數     GMAPS_FREE  每月免費載入次數（選填，未設定時為 10000）
//    密鑰 Secret  ADMIN_PASS  管理員密碼（改密碼後，所有裝置都需重新登入）
//    密鑰 Secret  FEEDBACK_KEY 讀取反饋用的金鑰（選填，未設定時 /ai/feedback 關閉）

const SOURCE = 'https://www.hsinchuiot.org/core/share/realtimelatest/SmartPole';
const CACHE_SEC = 30;
// 只允許這些網站讀取；要在其他網域使用，加在這裡
const ALLOWED_ORIGINS = [
  'https://jasonliaodm-ux.github.io',
];
// 可以存到雲端的設定項目（其餘一律拒絕）
const SYNC_KEYS = ['sp-settings', 'sp-device', 'sp-points', 'sp-meta', 'sp-mapcfg', 'sp-gmaps-key', 'sp-wall'];
const TOKEN_DAYS = 30;
const MAX_BODY = 5 * 1024 * 1024;

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

const json = (obj, status, origin) => new Response(JSON.stringify(obj), {
  status: status || 200,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders(origin) },
});

// ---------- 登入憑證（以管理員密碼簽章；改密碼即全部失效） ----------
const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function hmac(secret, text) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}
function sameText(a, b) {   // 固定時間比對，避免從回應時間猜出密碼
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
const adminUser = env => (env.ADMIN_USER || 'admin').trim();
async function makeToken(env) {
  const exp = Date.now() + TOKEN_DAYS * 864e5;
  const body = adminUser(env) + '.' + exp;
  return { token: body + '.' + await hmac(env.ADMIN_PASS, body), exp };
}
async function checkToken(env, req) {
  const m = /^Bearer (.+)$/.exec(req.headers.get('Authorization') || '');
  if (!m || !env.ADMIN_PASS) return null;
  const parts = m[1].split('.');
  if (parts.length !== 3) return null;
  const [user, exp, sig] = parts;
  if (user !== adminUser(env) || !(+exp > Date.now())) return null;
  return sameText(sig, await hmac(env.ADMIN_PASS, user + '.' + exp)) ? { user, exp: +exp } : null;
}

// 簡單的登入失敗限制（同一來源 IP 10 分鐘內最多錯 8 次）
const fails = new Map();
function tooMany(ip) {
  const f = fails.get(ip);
  return f && f.until > Date.now() && f.n >= 8;
}
function addFail(ip) {
  const f = fails.get(ip);
  if (!f || f.until < Date.now()) fails.set(ip, { n: 1, until: Date.now() + 600e3 });
  else f.n++;
}

// ---------- 設定讀寫 ----------
async function readConfig(env) {
  const c = await env.SP_KV.get('config', { type: 'json' });
  return c && typeof c === 'object' ? c : { rev: 0, updatedAt: null, data: {} };
}

// ---------- Google 地圖用量 ----------
const GMAPS_PERCENT = 90;
const gmapsFree = env => { const n = parseInt(env.GMAPS_FREE, 10); return n > 0 ? n : 10000; };
// Google 的每日配額以美國太平洋時間換日，月份也以同一時區計算
const gmapsMonth = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit' }).format(new Date()).slice(0, 7);
async function gmaps(request, env, origin) {
  if (!env.SP_DB) return json({ error: '用量統計尚未設定（缺少 SP_DB 綁定）' }, 503, origin);
  if (request.method !== 'GET' && request.method !== 'POST') return json({ error: 'Method Not Allowed' }, 405, origin);
  if (request.method === 'POST' && !ALLOWED_ORIGINS.includes(origin)) return json({ error: '不允許的來源' }, 403, origin);
  const month = gmapsMonth(), free = gmapsFree(env), limit = Math.floor(free * GMAPS_PERCENT / 100);
  try {
    await env.SP_DB.prepare('CREATE TABLE IF NOT EXISTS gmaps_usage (month TEXT PRIMARY KEY, used INTEGER NOT NULL)').run();
    let allowed;
    if (request.method === 'POST') {   // 檢查與加 1 在同一個指令完成，多人同時開啟也不會超過上限
      const hit = limit > 0 && await env.SP_DB.prepare('INSERT INTO gmaps_usage (month, used) VALUES (?1, 1) ON CONFLICT (month) DO UPDATE SET used = used + 1 WHERE used < ?2 RETURNING used').bind(month, limit).first();
      allowed = !!hit;
    }
    const row = await env.SP_DB.prepare('SELECT used FROM gmaps_usage WHERE month = ?1').bind(month).first();
    const used = row ? row.used : 0;
    return json({ gmaps: true, month, used, limit, free, allowed: allowed === undefined ? used < limit : allowed }, 200, origin);
  } catch (e) {
    return json({ error: '用量統計暫時無法使用' }, 503, origin);
  }
}

// ---------- 使用反饋 ----------
const FB_STATUS = ['待處理', '討論中', '已完成', '不調整', '已撤回'];
const FB_OPEN = ['待處理', '討論中'];
const FB_PAGES = { home: '即時資訊', points: '點位地圖', cameras: '攝影機牆', feedback: '使用反饋總覽' };
const FB_LIMIT = 4000;
class FbError extends Error { constructor(msg, status) { super(msg); this.status = status || 400; } }
const fbNo = id => 'F-' + String(id).padStart(3, '0');
const fbTime = t => (t ? new Date(t).toLocaleString('sv-SE', { timeZone: 'Asia/Taipei' }).slice(0, 16) : '');

let fbReady = null;
function fbInit(db) {   // 每個執行個體只建一次表；失敗時下次重試
  fbReady = fbReady || db.batch([
    // AUTOINCREMENT：單號由資料庫原子遞增，同時送出不會撞號，也不會重用
    db.prepare("CREATE TABLE IF NOT EXISTS feedback (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, username TEXT NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL, page TEXT NOT NULL, url TEXT, title TEXT, version TEXT, screen TEXT, theme TEXT, pos TEXT NOT NULL, selector TEXT, content TEXT NOT NULL, reply TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '', done_version TEXT NOT NULL DEFAULT '', updated_by TEXT, updated_at TEXT)"),
    db.prepare('CREATE TABLE IF NOT EXISTS feedback_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, who TEXT NOT NULL, action TEXT NOT NULL, no TEXT NOT NULL, page TEXT NOT NULL, detail TEXT NOT NULL)'),
  ]).catch(e => { fbReady = null; throw e; });
  return fbReady;
}
// 整理文字：去掉控制字元。給 label 時超過上限會明講沒存到，否則直接截短
function fbText(v, limit, label, required) {
  if (v != null && typeof v !== 'string') throw new FbError(`「${label || '資料'}」格式不正確。`);
  const s = (v || '').replace(/\r\n/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim(), n = [...s].length;
  if (required && !s) throw new FbError(`請填寫「${label}」。`);
  if (n <= limit) return s;
  if (label) throw new FbError(`「${label}」最多 ${limit} 個字，目前 ${n} 個字，沒有存到。`);
  return [...s].slice(0, limit).join('');
}
function fbUrl(v) {   // 只留本站網址，並移除可能含權杖的參數
  try {
    const u = new URL(v);
    if (!ALLOWED_ORIGINS.includes(u.origin)) return '';
    for (const k of [...u.searchParams.keys()]) if (/key|token|pass|secret|auth|sig/i.test(k)) u.searchParams.delete(k);
    return fbText(u.href, 2000);
  } catch (e) { return ''; }
}
async function fbBody(request) {
  let b = null;
  try { const t = await request.text(); if (t.length < 100000) b = JSON.parse(t); } catch (e) {}
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new FbError('資料格式不正確。');
  return b;
}
// 使用紀錄只記單號、頁面與狀態變化，不記反饋文字
const fbLog = (db, who, action, r, detail) => db.prepare('INSERT INTO feedback_log (at, who, action, no, page, detail) VALUES (?, ?, ?, ?, ?, ?)')
  .bind(new Date().toISOString(), who, action, fbNo(r.id), r.page, detail || '').run();
const fbState = r => ({ id: r.id, no: fbNo(r.id), status: r.status, reply: r.reply, reason: r.reason, done_version: r.done_version, updated_by: r.updated_by || '', updated_at: fbTime(r.updated_at) });
const fbFull = r => ({ ...fbState(r), at: fbTime(r.at), name: r.username, role: r.role, page: r.page, page_name: FB_PAGES[r.page] || r.page, url: r.url || '', title: r.title || '', version: r.version || '', screen: r.screen || '', theme: r.theme || '', pos: r.pos, selector: r.selector || '', content: r.content });
async function fbGet(db, id) {
  const r = await db.prepare('SELECT * FROM feedback WHERE id = ?').bind(id).first();
  if (!r) throw new FbError('找不到這筆反饋。', 404);
  return r;
}
// 寫入時再比對一次狀態與內容：讀取後被別人改過就拒絕，不會默默蓋掉
async function fbSave(db, r, set, who, action, detail) {
  const keys = Object.keys(set).filter(k => set[k] !== r[k]);
  if (!keys.length) return r;
  const out = await db.prepare(`UPDATE feedback SET ${keys.map(k => k + ' = ?').join(', ')}, updated_by = ?, updated_at = ? WHERE id = ? AND status = ? AND content = ? RETURNING *`)
    .bind(...keys.map(k => set[k]), who, new Date().toISOString(), r.id, r.status, r.content).first();
  if (!out) throw new FbError('這筆反饋剛才有更新，沒有存到，請重新整理後再試。', 409);
  await fbLog(db, who, action, r, [detail, out.status !== r.status ? `${r.status} → ${out.status}` : ''].filter(Boolean).join('；'));
  return out;
}
function fbHandle(d) {   // 處理資訊；反饋內容不在這裡，管理者與 AI 都不能代改
  const set = {};
  if ('status' in d) { if (!FB_STATUS.includes(d.status)) throw new FbError('狀態不正確。'); set.status = d.status; }
  for (const [k, label, n] of [['reply', '處理說明', FB_LIMIT], ['reason', '判斷理由', FB_LIMIT], ['done_version', '完成版本號', 60]]) if (k in d) set[k] = fbText(d[k], n, label);
  return set;
}

async function feedback(request, env, path) {
  const who = await checkToken(env, request);
  if (!who) throw new FbError('登入已失效，請重新登入。', 401);
  const db = env.SP_DB, me = who.user, method = request.method, q = new URL(request.url).searchParams;
  await fbInit(db);
  if (path === '/api/feedback' && method === 'GET') {
    if (q.get('all')) {
      const { results } = await db.prepare('SELECT * FROM feedback ORDER BY id DESC').all();
      return { pages: FB_PAGES, statuses: FB_STATUS, rows: results.map(fbFull) };
    }
    const page = q.get('page');
    if (!Object.hasOwn(FB_PAGES, page)) throw new FbError('找不到這個頁面。', 403);
    const { results } = await db.prepare('SELECT * FROM feedback WHERE page = ? ORDER BY id DESC').bind(page).all();
    const open = r => FB_OPEN.includes(r.status);
    return { total: results.length, open: results.filter(open).length, rows: results.slice(0, 200).map(r => ({
      id: r.id, no: fbNo(r.id), at: fbTime(r.at), name: r.username, pos: r.pos, content: r.content, status: r.status, reply: r.reply,
      can_edit: open(r) && r.username === me, can_withdraw: open(r) })) };
  }
  if (path === '/api/feedback' && method === 'POST') {
    const d = await fbBody(request);
    if (!Object.hasOwn(FB_PAGES, d.page)) throw new FbError('找不到這個頁面。', 403);
    const content = fbText(d.content, FB_LIMIT, '反饋內容', true);
    const size = [d.w, d.h].map(n => (Number.isInteger(n) && n >= 0 && n < 100000 ? n : 0));
    const r = await db.prepare('INSERT INTO feedback (at, username, role, status, page, url, title, version, screen, theme, pos, selector, content) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *')
      .bind(new Date().toISOString(), me, '管理員', FB_STATUS[0], d.page, fbUrl(d.url), fbText(d.title, 200), fbText(d.version, 20), size.join('×'), d.dark === false ? '亮色' : '暗色', fbText(d.pos, 500) || '整頁', fbText(d.selector, 1000), content).first();
    await fbLog(db, me, '送出', r);
    return { no: fbNo(r.id) };
  }
  const m = /^\/api\/feedback\/(\d{1,9})(\/content|\/withdraw)?$/.exec(path);
  if (!m) throw new FbError('Not Found', 404);
  if (method !== (m[2] === '/withdraw' ? 'POST' : 'PUT')) throw new FbError('Method Not Allowed', 405);
  const d = m[2] === '/withdraw' ? {} : await fbBody(request), r = await fbGet(db, +m[1]);
  if (!m[2]) {
    const set = fbHandle(d);
    return fbState(await fbSave(db, r, set, me, '處理'));
  }
  if (m[2] === '/content' && r.username !== me) throw new FbError('只有本人可以修改反饋內容。', 403);
  if (!FB_OPEN.includes(r.status)) throw new FbError(`這筆反饋的狀態是「${r.status}」，不能${m[2] === '/content' ? '再修改，沒有存到' : '撤回'}。`, 409);
  if (m[2] === '/withdraw') return fbState(await fbSave(db, r, { status: '已撤回' }, me, '撤回'));
  const content = fbText(d.content, FB_LIMIT, '反饋內容', true);
  return fbState(content === r.content ? r : await fbSave(db, r, { content, status: FB_STATUS[0] }, me, '編輯', '修改反饋內容'));
}

async function aiFeedback(request, env, path) {
  if (!env.FEEDBACK_KEY || !sameText(request.headers.get('X-Feedback-Key') || '', env.FEEDBACK_KEY)) throw new FbError('金鑰不正確，或伺服器尚未設定 FEEDBACK_KEY。', 403);
  const db = env.SP_DB;
  await fbInit(db);
  if (path === '/ai/feedback' && request.method === 'GET') {
    const st = new URL(request.url).searchParams.get('status');
    if (st && !FB_STATUS.includes(st)) throw new FbError('狀態不正確。');
    const { results } = await (st ? db.prepare('SELECT * FROM feedback WHERE status = ? ORDER BY id').bind(st) : db.prepare('SELECT * FROM feedback ORDER BY id')).all();
    return { count: results.length, rows: results.map(fbFull) };
  }
  const m = /^\/ai\/feedback\/F-(\d{3,9})$/.exec(path);
  if (!m || request.method !== 'POST') throw new FbError('Not Found', 404);
  const d = await fbBody(request), r = await fbGet(db, +m[1]);
  if (!FB_OPEN.includes(r.status)) throw new FbError(`${fbNo(r.id)} 的狀態是「${r.status}」，AI 不能再修改。`, 409);
  if (!FB_STATUS.slice(0, 4).includes(d.status)) throw new FbError('狀態須為：待處理、討論中、已完成、不調整。');
  // AI 讀過之後反饋人可能又編輯過：內容不同就不能結案
  if ('content' in d && d.content !== r.content) throw new FbError(`${fbNo(r.id)} 的內容在讀取後已被反饋人修改，請重新讀取再判斷。`, 409);
  fbText(d.reason, FB_LIMIT, '判斷理由', true);
  if (d.status === '已完成' || d.status === '不調整') fbText(d.reply, FB_LIMIT, '處理說明', true);
  if (d.status === '已完成') fbText(d.done_version, 60, '完成版本號', true);
  const set = fbHandle({ status: d.status, reason: d.reason, ...(d.reply ? { reply: d.reply } : {}), ...(d.done_version ? { done_version: d.done_version } : {}) });
  return fbState(await fbSave(db, r, set, 'AI 反饋處理', '處理'));
}
async function fbRun(fn, request, env, origin, path) {
  if (!env.SP_DB) return json({ error: '反饋儲存尚未設定（缺少 SP_DB 綁定）' }, 503, origin);
  try { return json(await fn(request, env, path), 200, origin); }
  catch (e) { return e instanceof FbError ? json({ error: e.message }, e.status, origin) : json({ error: '反饋資料庫暫時無法使用，請稍後再試。' }, 503, origin); }
}

async function api(request, env, origin, path) {
  if (path === '/api/gmaps') return gmaps(request, env, origin);
  if (path === '/api/feedback' || path.startsWith('/api/feedback/')) return fbRun(feedback, request, env, origin, path);
  if (!env.SP_KV) return json({ error: '雲端儲存尚未設定（缺少 SP_KV 綁定）' }, 503, origin);

  if (path === '/api/config' && request.method === 'GET') {
    return json(await readConfig(env), 200, origin);
  }

  if (path === '/api/login' && request.method === 'POST') {
    if (!env.ADMIN_PASS) return json({ error: '管理員密碼尚未設定（缺少 ADMIN_PASS）' }, 503, origin);
    const ip = request.headers.get('CF-Connecting-IP') || '?';
    if (tooMany(ip)) return json({ error: '登入失敗次數過多，請 10 分鐘後再試' }, 429, origin);
    let b = {};
    try { b = await request.json(); } catch (e) {}
    const ok = sameText(String(b.user || '').trim(), adminUser(env)) & sameText(String(b.pass || ''), env.ADMIN_PASS);
    if (!ok) { addFail(ip); return json({ error: '帳號或密碼錯誤' }, 401, origin); }
    fails.delete(ip);
    const t = await makeToken(env);
    return json({ ...t, user: adminUser(env) }, 200, origin);
  }

  if (path === '/api/me' && request.method === 'GET') {
    const who = await checkToken(env, request);
    return who ? json(who, 200, origin) : json({ error: '登入已失效，請重新登入' }, 401, origin);
  }

  if (path === '/api/config' && request.method === 'PUT') {
    const who = await checkToken(env, request);
    if (!who) return json({ error: '登入已失效，請重新登入' }, 401, origin);
    const len = +(request.headers.get('Content-Length') || 0);
    if (len > MAX_BODY) return json({ error: '設定內容太大' }, 413, origin);
    let b;
    try { b = await request.json(); } catch (e) { return json({ error: '格式錯誤' }, 400, origin); }
    const cur = await readConfig(env);
    const prevRev = cur.rev || 0;
    for (const [k, v] of Object.entries(b.set || {})) {
      if (!SYNC_KEYS.includes(k) || typeof v !== 'string') continue;
      cur.data[k] = v;
    }
    for (const k of b.del || []) if (SYNC_KEYS.includes(k)) delete cur.data[k];
    cur.rev = prevRev + 1;
    cur.updatedAt = new Date().toISOString();
    cur.updatedBy = who.user;
    await env.SP_KV.put('config', JSON.stringify(cur));
    return json({ rev: cur.rev, prevRev, updatedAt: cur.updatedAt, data: cur.data }, 200, origin);
  }

  return json({ error: 'Not Found' }, 404, origin);
}

// ---------- 空品轉接 ----------
async function relay(request, env, ctx, origin) {
  if (request.method !== 'GET') {
    return new Response('Method Not Allowed', { status: 405, headers: corsHeaders(origin) });
  }
  const cache = caches.default;
  const cacheKey = new Request(SOURCE);
  let res = await cache.match(cacheKey);

  if (!res) {
    try {
      const upstream = await fetch(SOURCE, {
        headers: { Accept: 'application/json' },
        cf: { cacheTtl: 0 },
      });
      if (!upstream.ok) throw new Error('upstream ' + upstream.status);
      const body = await upstream.text();
      JSON.parse(body); // 確認是合法 JSON 才快取
      res = new Response(body, {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': `public, max-age=${CACHE_SEC}`,
        },
      });
      ctx.waitUntil(cache.put(cacheKey, res.clone()));
    } catch (e) {
      return json({ error: '來源暫時無法連線' }, 502, origin);
    }
  }

  const out = new Response(res.body, res);
  out.headers.set('Cache-Control', 'no-store');
  for (const [k, v] of Object.entries(corsHeaders(origin))) out.headers.set(k, v);
  return out;
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }
    const path = new URL(request.url).pathname;
    if (path.startsWith('/api/')) return api(request, env, origin, path);
    if (path === '/ai/feedback' || path.startsWith('/ai/feedback/')) return fbRun(aiFeedback, request, env, origin, path);
    return relay(request, env, ctx, origin);
  },
};
