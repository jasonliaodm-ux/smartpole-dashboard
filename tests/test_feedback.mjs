// 使用反饋後端測試：node tests/test_feedback.mjs（Node 22 以上；以 SQLite 模擬 Cloudflare D1）
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

const src = readFileSync(new URL('../cloudflare/worker.js', import.meta.url), 'utf8');
const load = async () => (await import('data:text/javascript;base64,' + Buffer.from(src + '\n// ' + Math.random()).toString('base64'))).default;
const O = 'https://jasonliaodm-ux.github.io', KEY = 'test-key';

function d1() {
  const db = new DatabaseSync(':memory:');
  const prepare = (q, a = []) => ({ bind: (...x) => prepare(q, x), async run() { return db.prepare(q).run(...a); }, async first() { return db.prepare(q).get(...a) ?? null; }, async all() { return { results: db.prepare(q).all(...a) }; } });
  return { raw: db, prepare, async batch(list) { for (const s of list) await s.run(); } };
}
async function setup(extra) {
  const w = await load(), env = { SP_DB: d1(), SP_KV: { get: async () => null }, ADMIN_PASS: 'p', FEEDBACK_KEY: KEY, ...extra };
  const raw = async (m, path, body, headers) => {
    const r = await w.fetch(new Request('https://x' + path, { method: m, headers: { Origin: O, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }), env, {});
    return { s: r.status, d: await r.json() };
  };
  const { token } = (await raw('POST', '/api/login', { user: env.ADMIN_USER || 'admin', pass: 'p' })).d;
  const call = (m, path, body) => raw(m, path, body, { Authorization: 'Bearer ' + token });
  const ai = (m, path, body, key = KEY) => raw(m, path, body, { 'X-Feedback-Key': key });
  return { env, raw, call, ai, db: env.SP_DB?.raw, add: (content = '內容', more) => call('POST', '/api/feedback', { page: 'points', content, ...more }) };
}

test('未登入不能讀寫；沒有 D1 時明講', async () => {
  const t = await setup();
  for (const [m, p, b] of [['GET', '/api/feedback?page=points'], ['GET', '/api/feedback?all=1'], ['POST', '/api/feedback', { page: 'points', content: 'x' }], ['PUT', '/api/feedback/1', {}]]) assert.equal((await t.raw(m, p, b)).s, 401);
  assert.equal((await (await setup({ SP_DB: undefined })).add()).s, 503);
});
test('同時送出 50 筆不撞號', async () => {
  const t = await setup(), nos = (await Promise.all(Array.from({ length: 50 }, () => t.add()))).map(r => r.d.no);
  assert.equal(new Set(nos).size, 50); assert.ok(nos.includes('F-001') && nos.includes('F-050'));
});
test('不採用前端傳入的反饋人、時間、單號、狀態', async () => {
  const t = await setup();
  await t.add('內容', { id: 99, no: 'F-099', at: '2000-01-01', name: '冒名', username: '冒名', role: '主管', status: '已完成', url: O + '/a?token=abc&x=1', w: 390, h: 844 });
  const r = (await t.call('GET', '/api/feedback?all=1')).d.rows[0];
  assert.deepEqual([r.no, r.name, r.role, r.status, r.screen, r.url], ['F-001', 'admin', '管理員', '待處理', '390×844', O + '/a?x=1']);
  assert.notEqual(r.at.slice(0, 4), '2000');
});
test('內容檢查：空白、超過 4000 字、未知頁面、外站網址', async () => {
  const t = await setup();
  assert.equal((await t.add('  ')).s, 400); assert.equal((await t.add('字'.repeat(4001))).s, 400); assert.equal((await t.add('字'.repeat(4000))).s, 200);
  assert.equal((await t.add('x', { page: 'constructor' })).s, 403);
  await t.add('x', { url: 'javascript:alert(1)' }); assert.equal((await t.call('GET', '/api/feedback?all=1')).d.rows[0].url, '');
});
test('本人可編輯未結案的反饋，狀態回到待處理，其他欄位不變', async () => {
  const t = await setup(); await t.add('舊', { pos: '位置' }); const one = async () => (await t.call('GET', '/api/feedback?all=1')).d.rows[0], a = await one();
  assert.equal((await t.call('PUT', '/api/feedback/1/content', { content: '舊' })).s, 200); assert.equal((await one()).updated_by, '');
  await t.call('PUT', '/api/feedback/1', { status: '討論中', reply: '說明' });
  assert.equal((await t.call('PUT', '/api/feedback/1/content', { content: ' ' })).s, 400);
  assert.equal((await t.call('PUT', '/api/feedback/1/content', { content: '新' })).s, 200);
  const b = await one(); assert.deepEqual([b.content, b.status, b.no, b.at, b.pos, b.reply], ['新', '待處理', a.no, a.at, '位置', '說明']);
  for (const st of ['已完成', '不調整', '已撤回']) { await t.call('PUT', '/api/feedback/1', { status: st }); assert.equal((await t.call('PUT', '/api/feedback/1/content', { content: '再改' })).s, 409); }
  assert.equal((await one()).content, '新');
});
test('管理者不能改別人的反饋內容', async () => {
  const t = await setup(); await t.add('原文'); t.db.exec("UPDATE feedback SET username = '別人'");
  assert.equal((await t.call('PUT', '/api/feedback/1/content', { content: '代改' })).s, 403);
  await t.call('PUT', '/api/feedback/1', { content: '代改', username: 'x', status: '討論中' });
  const r = (await t.call('GET', '/api/feedback?all=1')).d.rows[0]; assert.deepEqual([r.content, r.name, r.status], ['原文', '別人', '討論中']);
});
test('撤回只改狀態；已結案不能撤回；面板計數', async () => {
  const t = await setup(); await t.add(); await t.add();
  assert.equal((await t.call('POST', '/api/feedback/1/withdraw')).d.status, '已撤回'); assert.equal((await t.call('POST', '/api/feedback/1/withdraw')).s, 409);
  const p = (await t.call('GET', '/api/feedback?page=points')).d; assert.deepEqual([p.total, p.open, p.rows[0].can_edit, p.rows[1].can_edit], [2, 1, true, false]);
  assert.ok(!('reason' in p.rows[0])); assert.equal((await t.call('GET', '/api/feedback?page=home')).d.total, 0);
});
test('AI 介面：金鑰、限制欄位、已結案不能改、內容變更時拒絕', async () => {
  const t = await setup(); await t.add('甲'); await t.add('乙');
  assert.equal((await t.ai('GET', '/ai/feedback', undefined, 'bad')).s, 403);
  const off = await setup({ FEEDBACK_KEY: undefined }); assert.equal((await off.ai('GET', '/ai/feedback', undefined, '')).s, 403);
  assert.equal((await t.ai('GET', '/ai/feedback?status=' + encodeURIComponent('待處理'))).d.count, 2);
  assert.equal((await t.raw('GET', '/api/config', undefined, { 'X-Feedback-Key': KEY })).s, 200);
  assert.equal((await t.raw('PUT', '/api/config', {}, { 'X-Feedback-Key': KEY })).s, 401);
  assert.equal((await t.ai('POST', '/ai/feedback/F-001', { status: '已撤回', reason: 'r' })).s, 400);
  assert.equal((await t.ai('POST', '/ai/feedback/F-001', { status: '已完成', reason: 'r' })).s, 400);
  assert.equal((await t.ai('POST', '/ai/feedback/F-001', { status: '討論中', reason: 'r', content: '別的' })).s, 409);
  assert.equal((await t.ai('POST', '/ai/feedback/F-001', { status: '已完成', reason: 'r', reply: 'x', done_version: '1', content: '甲' })).s, 200);
  assert.equal((await t.ai('POST', '/ai/feedback/F-001', { status: '待處理', reason: 'r' })).s, 409);
});
test('使用紀錄不含反饋文字', async () => {
  const t = await setup(); await t.add('機密文字'); await t.call('PUT', '/api/feedback/1/content', { content: '機密文字二' }); await t.call('POST', '/api/feedback/1/withdraw');
  const log = t.db.prepare('SELECT * FROM feedback_log').all(); assert.deepEqual(log.map(r => r.action), ['送出', '編輯', '撤回']); assert.ok(!JSON.stringify(log).includes('機密'));
});
test('原有功能不受影響：設定讀取與 Google 用量', async () => {
  const t = await setup(); assert.equal((await t.raw('GET', '/api/config')).d.rev, 0); assert.equal((await t.raw('POST', '/api/gmaps', {})).d.used, 1);
});
