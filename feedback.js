/* 使用反饋：右下角按鈕、面板、指著畫面選位置（各頁面共用；必須在 sync.js 之後載入）
 * - 只有登入管理員後才會出現；身分、時間、單號由雲端（cloudflare/worker.js）決定
 * - 使用者輸入的文字一律用 textContent 顯示，不組 HTML
 */
(function () {
  'use strict';
  const Y = window.SPSync;
  if (!Y || window.top !== window) return;   // 內嵌在設定頁裡的「點位設定」不重複顯示按鈕
  const VERSION = '2026.12.26-6';   // 網站版本（發佈日期）：改版時更新，反饋會記錄送出當時的版本
  const PAGES = { points: '點位地圖', cameras: '攝影機牆', feedback: '使用反饋總覽', home: '即時資訊' };
  const PAGE = Object.keys(PAGES).find(k => new RegExp('/' + k + '(\\.html)?$').test(location.pathname)) || 'home';
  const LIMIT = 4000, KEY = 'sp-feedback-draft', TAGS = { 待處理: 'wait', 討論中: 'talk', 已完成: 'done' };

  function el(tag, cls, s) { const e = document.createElement(tag); if (cls) e.className = cls; if (s) e.textContent = s; return e; }
  const css = el('style');
  css.textContent = `
#fb{--fb-up:0px;font:15px/1.5 'Noto Sans TC',system-ui,sans-serif;color:#E8EEF4;text-align:left}
#fb [hidden]{display:none!important}
#fb button,#fb textarea{font:inherit}
#fb .fb-b{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:38px;padding:0 14px;border-radius:10px;border:1px solid #2A4560;background:transparent;color:#E8EEF4;font-weight:700;font-size:14px;cursor:pointer}
#fb .fb-b:hover{background:#13283A}#fb .fb-b[aria-pressed=true]{background:#17324A;border-color:#7FD8E6;color:#7FD8E6}
#fb .fb-b.fb-pri{background:#7FD8E6;border-color:#7FD8E6;color:#0B1420}#fb .fb-b.fb-pri:hover{background:#A6E6F0}#fb .fb-b:disabled{opacity:.6;cursor:default}
#fb button:focus-visible,#fb textarea:focus-visible{outline:2px solid #7FD8E6;outline-offset:2px}
#fb #fb-btn{position:fixed;z-index:1200;right:calc(16px + env(safe-area-inset-right));bottom:calc(12px + env(safe-area-inset-bottom) + var(--fb-up));min-height:44px;border-radius:999px;box-shadow:0 4px 16px rgba(0,0,0,.5)}
#fb-n{min-width:22px;padding:0 6px;border-radius:999px;background:#0B1420;color:#7FD8E6;font-size:13px;line-height:22px;text-align:center}
#fb-panel{position:fixed;z-index:1201;right:calc(16px + env(safe-area-inset-right));bottom:calc(12px + env(safe-area-inset-bottom));width:min(420px,calc(100vw - 20px));height:min(600px,calc(100vh - 24px));height:min(600px,calc(100dvh - 24px));display:flex;flex-direction:column;background:#111D2B;border:1px solid #2A4560;border-radius:16px;box-shadow:0 16px 48px rgba(0,0,0,.6);overflow:hidden}
.fb-head{display:flex;align-items:center;justify-content:space-between;padding:8px 8px 8px 16px;border-bottom:1px solid #1E3247}
.fb-head b{font-size:17px}.fb-head small{margin-left:8px;color:#9FB0C0;font-size:13px}
#fb .fb-x{width:40px;height:40px;border:0;border-radius:10px;background:transparent;color:#9FB0C0;font-size:24px;line-height:1;cursor:pointer}
.fb-body{flex:1;overflow-y:auto;overscroll-behavior:contain;display:flex;flex-direction:column;gap:10px;padding:14px 16px}
.fb-body p{margin:0;overflow-wrap:anywhere}.fb-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.fb-hint{color:#9FB0C0;font-size:13px}
#fb textarea{display:block;width:100%;min-height:110px;flex:none;resize:vertical;background:#0B1420;color:#E8EEF4;border:1px solid #2A4560;border-radius:10px;padding:10px 12px;font-size:16px}
.fb-send{display:flex;align-items:center;justify-content:space-between;gap:10px}
.fb-old{margin-top:4px;padding-top:12px;border-top:1px solid #1E3247;display:flex;justify-content:space-between;gap:8px;font-weight:700}
#fb a{color:#7FD8E6;font-size:13px}
#fb-list{list-style:none;margin:0;padding:0;font-size:14px}#fb-list li{display:flex;flex-direction:column;gap:4px;padding:10px 0}#fb-list li+li{border-top:1px solid #1E3247}
#fb .fb-link{min-height:30px;padding:0 6px;border:0;background:transparent;color:#7FD8E6;font-size:13px;text-decoration:underline;cursor:pointer}
.fb-text{white-space:pre-wrap;overflow-wrap:anywhere}.fb-reply{padding:8px 10px;border-radius:8px;background:#0B1420}
.fb-tag{padding:1px 9px;border-radius:999px;font-size:12px;font-weight:700;background:#1E3247;color:#9FB0C0}
.fb-tag.wait{background:#3D3212;color:#F7DA7A}.fb-tag.talk{background:#17324A;color:#7FD8E6}.fb-tag.done{background:#14361F;color:#86E0A0}
.fb-row .fb-tag{margin-right:auto}
.fb-ok{color:#86E0A0;font-size:14px}.fb-err{color:#F59090;font-size:14px}
#fb-tip{position:fixed;z-index:1300;top:12px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:12px;width:max-content;max-width:calc(100vw - 20px);background:#0B1420;border:1px solid #7FD8E6;border-radius:12px;padding:8px 10px 8px 16px;font-weight:700;box-shadow:0 8px 24px rgba(0,0,0,.6)}
.fb-picking,.fb-picking *{cursor:crosshair!important}.fb-picking iframe{pointer-events:none!important}
.fb-hover{outline:3px solid #7FD8E6!important;outline-offset:-3px}.fb-on{outline:3px dashed #F7DA7A!important;outline-offset:-3px}
body.fb-room{padding-bottom:64px}
@media(max-width:900px){body.fb-room:not(.play){height:auto;min-height:100%}}
body.play #fb{display:none}body.play.fb-room{padding-bottom:0}
@media(max-width:600px){#fb-btn .fb-l{display:none}#fb #fb-btn{min-width:48px;min-height:48px;padding:0 12px}#fb-panel{right:10px;bottom:10px}}`;
  document.head.append(css);

  // 靜態版面（沒有使用者資料）
  const box = el('div'); box.id = 'fb'; box.hidden = true;
  box.innerHTML = `
<button type="button" class="fb-b fb-pri" id="fb-btn" data-fb="open" aria-expanded="false" aria-controls="fb-panel" aria-label="使用反饋" title="使用反饋">
  <svg width="20" height="20" viewBox="0 0 18 18" aria-hidden="true"><path d="M3 3.5h12a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H8l-3.5 3V13H3a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1zM5.5 7h7M5.5 9.8h4.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/></svg>
  <span class="fb-l">使用反饋</span><span id="fb-n" hidden></span></button>
<section id="fb-panel" role="dialog" aria-label="使用反饋" hidden>
  <div class="fb-head"><span><b>使用反饋</b><small>${PAGES[PAGE]}</small></span><button type="button" class="fb-x" data-fb="close" aria-label="關閉">×</button></div>
  <div class="fb-body">
    <div class="fb-row" id="fb-where"><button type="button" class="fb-b" data-fb="whole" id="fb-whole" aria-pressed="true">整頁</button><button type="button" class="fb-b" data-fb="pick" id="fb-pick" aria-pressed="false">指著畫面選位置</button></div>
    <p class="fb-hint" id="fb-pos"></p>
    <textarea id="fb-text" aria-label="反饋內容" placeholder="想怎麼調整、為什麼"></textarea>
    <div class="fb-send"><span class="fb-hint" id="fb-count"></span><span class="fb-row"><button type="button" class="fb-b" data-fb="cancel" id="fb-cancel" hidden>取消</button><button type="button" class="fb-b fb-pri" data-fb="send" id="fb-send">送出</button></span></div>
    <p id="fb-msg" role="status" hidden></p>
    <div class="fb-old"><span>這一頁的反饋</span>${PAGE === 'feedback' ? '' : '<a href="feedback.html">查看全部反饋</a>'}</div>
    <ul id="fb-list"></ul>
  </div>
</section>
<div id="fb-tip" role="status" hidden><span>點畫面上要說的地方，Esc 取消</span><button type="button" class="fb-b" data-fb="unpick">取消</button></div>`;
  document.body.append(box);
  const $ = id => document.getElementById(id), panel = $('fb-panel'), text = $('fb-text'), btn = $('fb-btn');
  let pick = null, picking = false, hover = null, busy = false, editing = null, draft = '', swallow = 0, seq = 0, on = null;

  /* ── 草稿：留在這個分頁，換頁或重新整理都還在；登出時清除 ── */
  function save() {
    if (editing) return;   // 編輯舊反饋時不蓋掉寫到一半的新反饋
    try { if (text.value) sessionStorage.setItem(KEY, text.value); else sessionStorage.removeItem(KEY); } catch (e) { /* 停用儲存時略過 */ }
  }
  function count() {
    const n = [...text.value].length;
    $('fb-count').textContent = n ? n.toLocaleString() + '／' + LIMIT.toLocaleString() + ' 字' : '';
    $('fb-count').classList.toggle('fb-err', n > LIMIT);
  }

  /* ── 不蓋住主要操作：頁面底部留出按鈕的高度；對話視窗的按鈕列在右下角時往上移 ── */
  function openDialog() { return [...document.querySelectorAll('[role=dialog][aria-modal=true]')].filter(d => d.getClientRects().length).pop() || null; }
  const dialogName = d => { const t = d && $(d.getAttribute('aria-labelledby')); return t ? own(t) : ''; };
  function place() {
    if (box.hidden || btn.hidden) return;
    box.style.setProperty('--fb-up', '0px');
    const d = openDialog(), b = btn.getBoundingClientRect();
    if (!d || !b.width) return;
    let inner = []; const f = document.querySelector('iframe.full');   // 點位設定的對話視窗在滿版的內嵌頁裡
    try { if (f) inner = [...f.contentDocument.querySelectorAll('.modal.open button')]; } catch (e) { /* 讀不到就略過 */ }
    const hit = (f ? inner : [...d.querySelectorAll('button,a')]).map(x => x.getBoundingClientRect()).filter(r => r.width && r.right > b.left - 8 && r.left < b.right + 8 && r.bottom > b.top - 8 && r.top < b.bottom + 8);
    if (hit.length) box.style.setProperty('--fb-up', Math.max(0, b.bottom - Math.min(...hit.map(r => r.top)) + 10) + 'px');
  }
  let placeTimer = 0;
  const later = () => { clearTimeout(placeTimer); placeTimer = setTimeout(place, 60); };
  document.querySelectorAll('[role=dialog][aria-modal=true]').forEach(d => new MutationObserver(later).observe(d, { attributes: true, attributeFilter: ['class', 'style', 'hidden'] }));
  addEventListener('resize', later);

  /* ── 描述被點到的元素（不含輸入框裡填的內容） ── */
  const clean = s => String(s || '').replace(/[▲▼↕]/g, '').replace(/\s+/g, ' ').trim();
  const cut = (s, n) => (s.length > (n || 40) ? s.slice(0, n || 40) + '…' : s);
  function own(e) {
    if (!e) return '';
    const c = e.cloneNode(true);
    c.querySelectorAll('input,select,textarea,script,style').forEach(x => x.remove());
    return clean(c.textContent);
  }
  function selector(e) {
    const out = [];
    for (let n = 0; e && e !== document.documentElement && n < 5; n++, e = e.parentElement) {
      if (e.id) { out.unshift('#' + CSS.escape(e.id)); break; }
      const same = e.parentElement ? [...e.parentElement.children].filter(x => x.localName === e.localName) : [e];
      out.unshift(e.localName + [...e.classList].filter(c => !c.startsWith('fb-')).map(c => '.' + CSS.escape(c)).join('') + (same.length > 1 ? ':nth-of-type(' + (same.indexOf(e) + 1) + ')' : ''));
    }
    return out.join(' > ');
  }
  function describe(e) {
    const out = [], add = s => { if (s && out[out.length - 1] !== s) out.push(s); };
    const dlg = e.closest('[role=dialog]');
    if (dlg) add(dialogName(dlg)); else if (e.closest('header')) add('頁首'); else if (e.closest('footer')) add('頁尾'); else add(PAGES[PAGE]);
    const sec = e.closest('section,fieldset,aside,.card'), h = sec && sec !== e && sec.querySelector('h2,h3,legend');
    if (h && !(dlg && own(h) === dialogName(dlg))) add(cut(own(h)));
    if (e.closest('#map,.mapwrap')) add('地圖');
    const td = e.closest('td,th'), tr = td && td.closest('tr'), tb = tr && tr.closest('table');
    if (tb && tb.tHead && tb.tHead.rows[0].cells[td.cellIndex]) {
      add('欄「' + cut(own(tb.tHead.rows[0].cells[td.cellIndex])) + '」');
      add(tr.parentElement === tb.tHead ? '標題列' : '列「' + (cut(own(tr.cells[0])) || '第 ' + (tr.sectionRowIndex + 1) + ' 列') + '」');
    }
    const row = e.closest('.prow,.tile,.cam'); if (row && row !== e) add('項目「' + (cut(own(row)) || row.getAttribute('aria-label') || '') + '」');
    const field = e.closest('input,select,textarea');
    if (field) {
      const l = field.labels && field.labels[0], n = (l && own(l)) || field.getAttribute('aria-label') || '';
      add('輸入框' + (n ? '「' + cut(n) + '」' : ''));
    } else {
      const b = e.closest('button,a,summary,label') || e;
      const t = (b.children.length > 6 ? '' : own(b)) || b.getAttribute('aria-label') || b.title;
      if (t) add('「' + cut(clean(t)) + '」'); else if (e.matches('img,video,canvas,iframe')) add('影像');
    }
    return out.join(' › ').slice(0, 500);
  }

  /* ── 選位置 ── */
  function mark() {
    document.querySelectorAll('.fb-on').forEach(e => e.classList.remove('fb-on'));
    if (pick && !panel.hidden && pick.el.isConnected) pick.el.classList.add('fb-on');
  }
  function over(e) { if (hover === e) return; if (hover) hover.classList.remove('fb-hover'); hover = e; if (e) e.classList.add('fb-hover'); }
  function start() {
    picking = true; pick = null; shown(false); mark(); btn.hidden = true; $('fb-tip').hidden = false;
    document.documentElement.classList.add('fb-picking');
    if (document.activeElement) document.activeElement.blur();
  }
  function stop(e) {
    picking = false; swallow = Date.now() + 400; over(null); btn.hidden = false; $('fb-tip').hidden = true;
    document.documentElement.classList.remove('fb-picking');
    if (e) { let pos; try { pos = describe(e); } catch (x) { /* 描述失敗時只記頁面 */ } pick = { el: e, pos: pos || PAGES[PAGE], sel: selector(e) }; }
    shown(true); target(); text.focus();
  }
  const inBox = e => e.target instanceof Node && box.contains(e.target);
  function block(e) {   // capture 階段攔截，原本的連結、按鈕、地圖、表單都不會動作；選完後短暫攔住同一次點擊的後續事件
    if (inBox(e) || (!picking && (Date.now() > swallow || !/^(click|mouseup|dblclick|submit)$/.test(e.type)))) return;
    if (e.cancelable) e.preventDefault();
    e.stopImmediatePropagation();
    if (!picking || !(e.target instanceof Element) || e.target === document.documentElement) return;
    if (e.type === 'click' || (e.type === 'pointerup' && e.target.closest(':disabled'))) stop(e.target);   // 停用的按鈕不會送出 click
  }
  ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu', 'submit', 'dragstart'].forEach(t => addEventListener(t, block, true));
  addEventListener('pointermove', e => { if (picking) over(inBox(e) || !(e.target instanceof Element) ? null : e.target); }, true);
  addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape' && (picking || !panel.hidden)) { e.preventDefault(); e.stopImmediatePropagation(); if (picking) stop(); else close(); }
    else if (picking && (e.key === 'Enter' || e.key === ' ') && !inBox(e)) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);

  /* ── 面板 ── */
  function shown(v) { panel.hidden = !v; btn.hidden = v; btn.setAttribute('aria-expanded', v); }
  function close() { shown(false); mark(); place(); btn.focus(); }
  function target() {
    $('fb-where').hidden = !!editing; $('fb-cancel').hidden = !editing; $('fb-send').textContent = editing ? '重新提交' : '送出';
    if (editing) { $('fb-pos').textContent = '編輯 ' + editing.no + '（位置不變：' + editing.pos + '）'; return mark(); }
    $('fb-whole').setAttribute('aria-pressed', !pick); $('fb-pick').setAttribute('aria-pressed', !!pick);
    $('fb-pick').textContent = pick ? '重新選位置' : '指著畫面選位置';
    $('fb-pos').textContent = pick ? '位置：' + pick.pos : '對整個頁面的反饋'; mark();
  }
  function badge(n) { $('fb-n').hidden = !n; $('fb-n').textContent = n || ''; btn.title = n ? '使用反饋（這一頁有 ' + n + ' 筆還沒處理完）' : '使用反饋'; }
  function say(s, err) { const m = $('fb-msg'); m.hidden = !s; m.textContent = s || ''; m.className = err ? 'fb-err' : 'fb-ok'; }
  async function api(method, path, body) {
    try { return await Y.request('/feedback' + path, { method, body }); }
    catch (e) {
      if (e.status && !/^HTTP /.test(e.message)) throw e;
      throw new Error(e.status ? '雲端沒有正常回應，請稍後再試。' : '連不到雲端，請確認網路後再試。');
    }
  }
  function button(name, fn) { const b = el('button', 'fb-link', name); b.type = 'button'; b.addEventListener('click', () => fn(b)); return b; }
  function item(r) {
    const li = el('li'), top = el('div', 'fb-row');
    top.append(el('b', '', r.no), el('span', 'fb-tag ' + (TAGS[r.status] || ''), r.status));
    if (r.can_edit) top.append(button('編輯', () => edit(r)));
    if (r.can_withdraw) top.append(button('撤回', b => withdraw(r, b)));
    li.append(top, el('p', 'fb-hint', r.at + '　' + r.name + '　' + r.pos), el('p', 'fb-text', r.content));
    if (r.reply) li.append(el('p', 'fb-text fb-reply', '處理說明：' + r.reply));
    return li;
  }
  async function load() {
    const n = ++seq, list = $('fb-list');
    if (!list.children.length) list.append(el('li', 'fb-hint', '讀取中…'));
    try {
      const d = await api('GET', '?page=' + PAGE);
      if (n !== seq) return;
      badge(d.open); list.replaceChildren(...d.rows.map(item));
      if (!d.rows.length) list.append(el('li', 'fb-hint', '還沒有反饋。'));
      if (d.total > d.rows.length) list.append(el('li', 'fb-hint', '只顯示最近 ' + d.rows.length + ' 筆'));
    } catch (e) {
      if (n !== seq) return;
      const li = el('li', 'fb-err', '讀不到這一頁的反饋：' + e.message); li.append(button('重試', load)); list.replaceChildren(li);
    }
  }
  /* ── 編輯自己還沒處理完的反饋：借用同一個輸入框，結束後還原寫到一半的內容 ── */
  function edit(r) {
    if (busy) return;
    if (!editing) draft = text.value;
    editing = r; pick = null; text.value = r.content; count(); target(); say(''); text.focus(); text.scrollIntoView({ block: 'nearest' });
  }
  function cancel() { if (busy) return; editing = null; text.value = draft; draft = ''; count(); target(); say(''); }
  async function send() {
    if (busy) return;
    const v = text.value.trim(), b = $('fb-send'), open = dialogName(openDialog());
    say('');
    if (!v) { say('請填寫反饋內容。', true); return text.focus(); }
    if ([...v].length > LIMIT) return say('最多 ' + LIMIT + ' 個字，還沒有存到。', true);
    busy = true; b.disabled = true; b.textContent = '送出中'; text.readOnly = true;
    try {
      if (editing) {
        const r = await api('PUT', '/' + editing.id + '/content', { content: v });
        busy = false; cancel(); say('已重新提交 ' + r.no);
      } else {
        const r = await api('POST', '', { page: PAGE, url: location.href, title: document.title, version: VERSION, w: innerWidth, h: innerHeight, dark: true,
          pos: pick ? pick.pos : open ? '整頁（開啟中：' + open + '）' : '整頁', selector: pick ? pick.sel : '', content: v });
        text.value = ''; pick = null; save(); count(); target(); say('已送出 ' + r.no);
      }
      load(); dispatchEvent(new Event('sp-feedback'));
    } catch (e) { say('沒有存到，內容還保留在上面。' + e.message, true); }
    busy = false; b.disabled = false; b.textContent = editing ? '重新提交' : '送出'; text.readOnly = false;
  }
  async function withdraw(r, b) {
    if (!b.dataset.sure) { b.dataset.sure = 1; b.textContent = '確定撤回？'; setTimeout(() => { if (b.isConnected && !b.disabled) { delete b.dataset.sure; b.textContent = '撤回'; } }, 4000); return; }
    b.disabled = true;
    try { await api('POST', '/' + r.id + '/withdraw'); if (editing && editing.id === r.id) cancel(); say('已撤回，紀錄仍會保留。'); dispatchEvent(new Event('sp-feedback')); } catch (e) { say('沒有撤回：' + e.message, true); }
    load();
  }
  const act = { open: () => { shown(true); target(); say(''); load(); text.focus(); }, close, pick: start, unpick: () => stop(), whole: () => { pick = null; target(); }, send, cancel };
  box.addEventListener('click', e => { const b = e.target.closest('[data-fb]'); if (b) act[b.dataset.fb](b); });
  text.addEventListener('input', () => { save(); count(); });

  /* ── 登入才顯示；登出時清除草稿 ── */
  function auth() {
    const now = Y.loggedIn;
    if (now === on) return;
    if (!now && on) {   // 登出：不讓下一位使用者看到內容
      if (picking) stop();
      editing = null; pick = null; text.value = draft = ''; save(); seq++; $('fb-list').replaceChildren(); badge(0); shown(false); mark();
    }
    on = now; box.hidden = !now; document.body.classList.toggle('fb-room', now);
    dispatchEvent(new Event('resize'));   // 底部留白後，地圖與攝影機牆要重新計算大小
    if (now) { try { text.value = sessionStorage.getItem(KEY) || ''; } catch (e) { /* 同上 */ } count(); target(); load(); place(); }
  }
  addEventListener('pageshow', e => { if (e.persisted) { pick = null; target(); } });
  window.SPFeedback = { api, load, tags: TAGS };   // 總覽頁共用
  Y.onChange(auth); auth();
})();
