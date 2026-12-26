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
//
// 需要在 Cloudflare 後台設定：
//    KV 綁定      SP_KV       （存放設定）
//    環境變數     ADMIN_USER  管理員帳號（未設定時為 admin）
//    D1 綁定      SP_DB       （存放 Google 地圖用量；資料表會自動建立）
//    環境變數     GMAPS_FREE  每月免費載入次數（選填，未設定時為 10000）
//    密鑰 Secret  ADMIN_PASS  管理員密碼（改密碼後，所有裝置都需重新登入）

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

async function api(request, env, origin, path) {
  if (path === '/api/gmaps') return gmaps(request, env, origin);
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
    return relay(request, env, ctx, origin);
  },
};
