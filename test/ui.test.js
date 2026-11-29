'use strict';
/* בדיקות ברמת ממשק בלי תלות חיצונית: ה-<script> של index.html ו-i18n.js
   רצים ב-vm מול DOM מינימלי (נבנה מה-HTML עצמו) וגשר Otzaria מדומה.
   אין רשת ואין מדידת renderer; זו בדיקת חיווט ולוגיקת ממשק. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = path.join(__dirname, '..', 'src');
const html = fs.readFileSync(path.join(SRC, 'index.html'), 'utf8');
const inline = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const read = f => fs.readFileSync(path.join(SRC, f), 'utf8');

class El {
  constructor(tag, attrs, text) {
    this.tagName = tag.toUpperCase();
    this.attrs = Object.assign({}, attrs);
    this.textContent = text || '';
    this.value = '';
    this.disabled = false;
    this.dataset = {};
    this.handlers = {};
    for (const k in this.attrs) {
      if (k.startsWith('data-') && !k.startsWith('data-i18n')) {
        this.dataset[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = this.attrs[k];
      }
    }
    const cls = new Set((this.attrs.class || '').split(/\s+/).filter(Boolean));
    this.classList = {
      add: c => cls.add(c), remove: c => cls.delete(c), contains: c => cls.has(c),
      toggle: (c, on) => { const v = on === undefined ? !cls.has(c) : on; if (v) cls.add(c); else cls.delete(c); }
    };
    this.style = { setProperty() {} };
  }
  getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; }
  setAttribute(n, v) { this.attrs[n] = v; }
  hasAttribute(n) { return n in this.attrs; }
  addEventListener(t, fn) { (this.handlers[t] = this.handlers[t] || []).push(fn); }
  closest() { return null; }
}

function boot() {
  const els = [];
  const re = /<(\w+)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*>([^<]*)/g;
  let m;
  while ((m = re.exec(html))) {
    if (m[1] === 'script' || m[1] === 'style') continue;
    const attrs = {};
    m[2].replace(/([\w-]+)(?:="([^"]*)")?/g, (_, k, v) => { attrs[k] = v === undefined ? '' : v; });
    els.push(new El(m[1], attrs, m[3]));
  }
  const byId = {};
  els.forEach(e => { if (e.attrs.id) byId[e.attrs.id] = e; });
  const sel = s => {
    if (s[0] === '.') return els.filter(e => e.classList.contains(s.slice(1)));
    const a = /^\[([\w-]+)\]$/.exec(s);
    return a ? els.filter(e => a[1] in e.attrs) : [];
  };
  const document = {
    documentElement: new El('html', {}, ''), body: new El('body', {}, ''),
    getElementById: id => byId[id] || null,
    querySelectorAll: sel, addEventListener() {}
  };
  document.body.querySelectorAll = sel;

  const handlers = {}, calls = [];
  const mock = { fetch: null, locale: { language: 'en', textDirection: 'ltr' } };
  const Otzaria = {
    on(n, fn) { (handlers[n] = handlers[n] || []).push(fn); },
    call(method, params) {
      calls.push({ method, params });
      if (method === 'network.fetchStream') return mock.fetch(params);
      if (method === 'app.getLocale') return Promise.resolve({ success: true, data: mock.locale });
      return Promise.resolve(true);
    }
  };
  const ctx = vm.createContext({
    document, Otzaria, console, clearTimeout, clearInterval, navigator: {}, TextEncoder,
    setTimeout: (f, ms) => setTimeout(f, ms).unref(),
    setInterval: (f, ms) => setInterval(f, ms).unref()
  });
  ctx.addEventListener = () => {};
  ctx.window = ctx;
  ctx.self = ctx;
  ['core.js', 'i18n/en.js', 'i18n/i18n.js'].forEach(f => vm.runInContext(read(f), ctx, { filename: f }));
  vm.runInContext(inline, ctx, { filename: 'index.html' });
  const emit = (n, p) => (handlers[n] || []).forEach(fn => fn(p));
  return { ctx, els, byId, handlers, calls, mock, emit };
}

const tick = () => new Promise(r => setImmediate(r));
const settle = async () => { for (let i = 0; i < 12; i++) await tick(); };
const okStream = w => {
  const items = [
    { type: 'response', status: 200, ok: true, headers: {} },
    { type: 'data', body: JSON.stringify({ data: [{ nakdan: { options: [{ w }] } }] }) }
  ];
  let i = 0;
  return {
    [Symbol.asyncIterator]() { return this; },
    next: () => Promise.resolve(i < items.length ? { done: false, value: items[i++] } : { done: true }),
    return: () => Promise.resolve({ done: true })
  };
};
const posts = h => h.calls.filter(c => c.method === 'network.fetchStream').length;
const LOCALE = { key: 'key-settings-language' };

test('ui: סקריפט ה-inline תקין תחבירית', () => {
  new vm.Script(inline);
});

test('ui: תפריט הקשר מציב קלט, מנקד ומציג תוצאה; חזרה זהה בלי POST', async () => {
  const h = boot(); h.mock.fetch = () => okStream('שָׁלוֹם');
  h.emit('plugin.boot', { app: { language: 'he' }, theme: null });
  h.emit('reader.context_menu_item_clicked', { itemId: 'niqqud-selected', selectedText: 'שלום' });
  assert.strictEqual(h.byId.inputText.value, 'שלום');
  assert.strictEqual(h.byId.btnNiqqud.disabled, true);
  await settle();
  assert.strictEqual(h.byId.resultBox.textContent, 'שָׁלוֹם');
  assert.strictEqual(h.byId.btnNiqqud.disabled, false);
  assert.ok(h.byId.resultSection.classList.contains('visible'));
  h.ctx.runNiqqud();
  await settle();
  assert.strictEqual(posts(h), 1);
  assert.strictEqual(h.byId.btnNiqqud.disabled, false);
});

test('ui: קלט ענק מאירוע תפריט אינו מוצב ב-textarea ואינו נשלח', async () => {
  const h = boot(); h.mock.fetch = () => okStream('x');
  h.emit('reader.context_menu_item_clicked', { itemId: 'niqqud-selected', selectedText: 'א'.repeat(1000000) });
  await settle();
  assert.strictEqual(h.byId.inputText.value, '');
  assert.strictEqual(posts(h), 0);
  assert.ok(h.byId.errorBox.classList.contains('visible'));
});

test('ui: Clear מרוקן DOM ומצב, ותוצאה מאוחרת אינה מופיעה', async () => {
  const h = boot();
  let release;
  h.mock.fetch = () => ({
    [Symbol.asyncIterator]() { return this; },
    next: () => new Promise(r => { release = r; }),
    return: () => Promise.resolve({ done: true })
  });
  h.byId.inputText.value = 'שלום'; h.ctx.runNiqqud();
  await settle();
  h.ctx.clearAll();
  if (release) release({ done: false, value: { type: 'response', status: 200, ok: true, headers: {} } });
  await settle();
  assert.strictEqual(h.byId.inputText.value, '');
  assert.strictEqual(h.byId.resultBox.textContent, '');
  assert.ok(!h.byId.resultSection.classList.contains('visible'));
  assert.ok(!h.byId.errorBox.classList.contains('visible'));
  assert.strictEqual(h.byId.btnNiqqud.disabled, false);
  const last = h.calls.filter(c => c.method === 'plugin.setRestoreState').pop();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(last.params.state)),
    { v: 1, input: '', genre: 'modern', result: null });
});

test('ui: i18n he->en->he; תוצאת משתמש השווה למפתח תרגום אינה משתנה', async () => {
  const h = boot(); h.mock.fetch = () => okStream('העתק');
  h.emit('plugin.boot', { app: { language: 'he' } });
  h.byId.inputText.value = 'העתק'; h.ctx.runNiqqud();
  await settle();
  assert.strictEqual(h.byId.resultBox.textContent, 'העתק');
  const heBtn = h.byId.btnNiqqud.textContent, heClear = h.byId.btnClear.textContent;
  h.emit('settings.changed', LOCALE); await settle();
  assert.notStrictEqual(h.byId.btnClear.textContent, heClear);
  assert.notStrictEqual(h.byId.btnNiqqud.textContent, heBtn);
  assert.strictEqual(h.byId.resultBox.textContent, 'העתק');
  h.mock.locale = { language: 'he', textDirection: 'rtl' };
  h.emit('settings.changed', LOCALE); await settle();
  assert.strictEqual(h.byId.btnClear.textContent, heClear);
  assert.strictEqual(h.byId.btnNiqqud.textContent, heBtn);
  assert.strictEqual(h.byId.resultBox.textContent, 'העתק');
});

test('ui: מאזין שפה יחיד וקריאת locale אחת לאירוע, גם אחרי 20 init', async () => {
  const h = boot();
  for (let i = 0; i < 20; i++) h.ctx.I18n.init({ app: { language: 'he' } });
  assert.strictEqual((h.handlers['settings.changed'] || []).length, 1);
  const before = h.calls.filter(c => c.method === 'app.getLocale').length;
  h.emit('settings.changed', LOCALE); await settle();
  assert.strictEqual(h.calls.filter(c => c.method === 'app.getLocale').length - before, 1);
});

test('ui: שגיאה מתורגמת מחדש בהחלפת שפה; כשל משוב לא משנה תוצאה ולא משאיר loading', async () => {
  const h = boot(); h.mock.fetch = () => okStream('שלום');
  h.emit('plugin.boot', { app: { language: 'he' } });
  const orig = h.ctx.Otzaria.call;
  h.ctx.Otzaria.call = (m, p) => (m.startsWith('ui.') ? Promise.reject(new Error('x')) : orig(m, p));
  h.byId.inputText.value = 'שלום'; h.ctx.runNiqqud(); await settle();
  assert.strictEqual(h.byId.resultBox.textContent, 'שלום');
  assert.strictEqual(h.byId.btnNiqqud.disabled, false);
  h.ctx.showError({ code: 'bad_response' });
  const he = h.byId.errorBox.textContent;
  h.emit('settings.changed', LOCALE); await settle();
  assert.notStrictEqual(h.byId.errorBox.textContent, he);
});

test('ui: שחזור מצב ב-boot, ואירוע תפריט שהקדים את ה-boot אינו נדרס', async () => {
  const h = boot(); h.mock.fetch = () => okStream('חדש');
  h.emit('reader.context_menu_item_clicked', { itemId: 'niqqud-selected', selectedText: 'חדש' });
  h.emit('plugin.boot', { app: { language: 'he' },
    restore: { state: { v: 1, input: 'ישן', genre: 'talmud', result: null } } });
  assert.strictEqual(h.byId.inputText.value, 'חדש');
  const h2 = boot();
  h2.emit('plugin.boot', { app: { language: 'he' }, restore: { state: { v: 1, input: 'ישן', genre: 'talmud',
    result: { input: 'ישן', genre: 'talmud', text: 'יָשָׁן' } } } });
  assert.strictEqual(h2.byId.inputText.value, 'ישן');
  assert.strictEqual(h2.byId.resultBox.textContent, 'יָשָׁן');
  assert.strictEqual(posts(h2), 0);
});
