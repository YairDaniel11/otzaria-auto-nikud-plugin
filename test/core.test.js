'use strict';
/* בדיקות דטרמיניסטיות ללוגיקה (node --test test/). ללא רשת, ללא DOM.
   הגשר ושעון מדומים; הבדיקות אינן מודדות ביצועי renderer. */
const test = require('node:test');
const assert = require('node:assert');
const C = require('../src/core.js');

const EP = ['https://a/api', 'https://b/api'];

function mockClock() {
  let t = 0; const timers = [];
  return {
    now: () => t,
    timer: (ms, fn) => { const e = { at: t + ms, fn, off: false }; timers.push(e); return () => { e.off = true; }; },
    advance(ms) {
      t += ms;
      timers.filter(e => !e.off && e.at <= t).forEach(e => { e.off = true; e.fn(); });
    },
    get live() { return timers.filter(e => !e.off).length; }
  };
}

const tick = () => new Promise(r => setImmediate(r));
const okJson = words => JSON.stringify({ data: words.map(w => ({ nakdan: { options: [{ w }] } })) });

/* זרם מדומה: steps = מערך של פריטים / Promise תלוי (hang) */
function stream(items, opts = {}) {
  let i = 0; const s = { returned: false };
  s.iter = {
    [Symbol.asyncIterator]() { return this; },
    next() {
      if (i >= items.length) return opts.hang ? new Promise(() => {}) : Promise.resolve({ done: true });
      return Promise.resolve({ done: false, value: items[i++] });
    },
    return() { s.returned = true; return Promise.resolve({ done: true }); }
  };
  return s;
}
const resp = (status = 200, headers = {}) => ({ type: 'response', status, ok: status < 300, headers });
const data = body => ({ type: 'data', body });

function setup(handler, extra = {}) {
  const clock = mockClock(); const calls = []; const ev = { results: [], errors: [], idle: 0, starts: 0 };
  const m = C.createManager(Object.assign({
    call: (method, p) => { calls.push(p); return handler(p, calls.length - 1).iter; },
    endpoints: EP, apiKey: 'k', now: clock.now, timer: clock.timer,
    hooks: {
      onStart() { ev.starts++; }, onResult: (o, t) => ev.results.push(t),
      onError: (o, e) => ev.errors.push(e), onIdle() { ev.idle++; }
    }
  }, extra));
  return { m, clock, calls, ev };
}

test('extract: מסיר | ומתג, ושומר ניקוד חלקי/רווחים/מפרידים', () => {
  const out = C.extractNiqqud([
    { nakdan: { options: [{ w: 'שָׁ|לוֹםֽ' }] } },
    { str: ' ' },
    { nakdan: { word: 'עולם' } },
    { nakdan: { options: [] }, str: '\n' }
  ]);
  assert.strictEqual(out, 'שָׁלוֹם עולם\n');
});

test('extract: סכימה לא תקינה נדחית', () => {
  for (const bad of [undefined, {}, [], [null], [{ nakdan: { options: 'x' } }],
    [{ nakdan: { options: [{ w: 5 }] } }]]) {
    assert.throws(() => C.extractNiqqud(bad), e => e.code === 'bad_response');
  }
  assert.throws(() => C.parseResponse('not json', 'x'), e => e.code === 'bad_response');
  assert.throws(() => C.parseResponse(okJson(['']), 'שלום'), e => e.code === 'bad_response');
});

test('validateInput: 5000 תקין, 5001 נדחה, לא-מחרוזת נדחה', () => {
  assert.ok(C.validateInput('א'.repeat(5000)).ok);
  assert.strictEqual(C.validateInput('א'.repeat(5001)).reason, 'too_long');
  assert.strictEqual(C.validateInput(null).reason, 'empty');
  assert.strictEqual(C.validateInput('  ').reason, 'empty');
});

test('הצלחה: גוף JSON מפוצל באמצע tokens', async () => {
  const body = okJson(['שָׁלוֹם', ' ']);
  const { m, ev } = setup(() => stream([resp(), data(body.slice(0, 7)), data(body.slice(7, 30)), data(body.slice(30))]));
  m.request({ text: 'שלום', genre: 'modern' });
  await tick(); await tick(); await tick();
  assert.deepStrictEqual(ev.results, ['שָׁלוֹם ']);
  assert.strictEqual(ev.idle, 1);
});

test('burst של 20 אירועים: לא 20 בקשות; הבחירה האחרונה מטופלת', async () => {
  const { m, ev, calls } = setup(() => stream([resp()], { hang: true }));
  for (let i = 0; i < 20; i++) m.request({ text: 'טקסט' + i, genre: 'modern' });
  for (let i = 0; i < 10; i++) await tick();
  assert.ok(calls.length <= 2, 'calls=' + calls.length);
  assert.ok(JSON.parse(calls[calls.length - 1].body).data === 'טקסט19');
  assert.strictEqual(ev.results.length, 0);
});

test('אותו קלט פעמיים בזמן ריצה מתאחד', async () => {
  const { m, calls } = setup(() => stream([resp()], { hang: true }));
  assert.strictEqual(m.request({ text: 'א', genre: 'modern' }).status, 'started');
  assert.strictEqual(m.request({ text: 'א', genre: 'modern' }).status, 'joined');
  await tick();
  assert.strictEqual(calls.length, 1);
});

test('השלמה בסדר הפוך אינה דורסת תוצאה חדשה', async () => {
  const resolvers = [];
  const { m, ev } = setup((p, i) => {
    const s = stream([]);
    s.iter.next = () => new Promise(r => resolvers.push(r));
    return s;
  });
  m.request({ text: 'ישן', genre: 'modern' });
  await tick();
  m.request({ text: 'חדש', genre: 'modern' });   // מבטל את הישן ומעמיד בתור
  await tick(); await tick();
  // הישן משלים באיחור: אין callback
  resolvers[0] && resolvers[0]({ done: false, value: resp() });
  await tick();
  assert.strictEqual(ev.results.length, 0);
  assert.strictEqual(ev.errors.length, 0);
});

test('Clear בזמן בקשה: סוגר זרם, אין תוצאה מאוחרת ואין שגיאה', async () => {
  const s = stream([resp()], { hang: true });
  const { m, ev } = setup(() => s);
  m.request({ text: 'א', genre: 'modern' });
  await tick();
  m.cancel();
  await tick(); await tick();
  assert.ok(s.returned, 'iterator.return נקרא');
  assert.deepStrictEqual([ev.results.length, ev.errors.length], [0, 0]);
  assert.strictEqual(m.busy, false);
});

test('ביטול בזמן המתנה לכותרות', async () => {
  const s = stream([], { hang: true });
  const { m, ev } = setup(() => s);
  m.request({ text: 'א', genre: 'modern' });
  await tick(); m.cancel(); await tick(); await tick();
  assert.ok(s.returned); assert.strictEqual(ev.errors.length, 0);
});

test('4xx: בלי fallback; גוף שגיאה גדול נקרא רק כ-prefix וסוגר', async () => {
  for (const st of [400, 401, 403, 413, 422]) {
    const s = stream([resp(st), data('x'.repeat(1500)), data('y'.repeat(1500)), data('z')]);
    const { m, ev, calls } = setup(() => s);
    m.request({ text: 'א', genre: 'modern' });
    for (let i = 0; i < 10; i++) await tick();
    assert.strictEqual(calls.length, 1, 'status ' + st);
    assert.strictEqual(ev.errors[0].status, st);
    assert.ok(s.returned);
  }
});

test('5xx: fallback יחיד לשרת השני; כשל כפול נעצר', async () => {
  const { m, ev, calls } = setup(() => stream([resp(503)]));
  m.request({ text: 'א', genre: 'modern' });
  for (let i = 0; i < 12; i++) await tick();
  assert.deepStrictEqual(calls.map(c => c.url), EP);
  assert.strictEqual(ev.errors.length, 1);
});

test('5xx ואז הצלחה בשרת השני', async () => {
  const { m, ev } = setup((p, i) => i === 0 ? stream([resp(502)]) : stream([resp(), data(okJson(['א']))]));
  m.request({ text: 'א', genre: 'modern' });
  for (let i = 0; i < 12; i++) await tick();
  assert.deepStrictEqual(ev.results, ['א']);
});

test('429: כיבוד Retry-After באותו endpoint, פעם אחת', async () => {
  const { m, ev, calls, clock } = setup((p, i) => i === 0
    ? stream([resp(429, { 'Retry-After': '2' })]) : stream([resp(), data(okJson(['ב']))]));
  m.request({ text: 'ב', genre: 'modern' });
  for (let i = 0; i < 6; i++) await tick();
  assert.strictEqual(calls.length, 1);
  clock.advance(2000);
  for (let i = 0; i < 8; i++) await tick();
  assert.deepStrictEqual(calls.map(c => c.url), [EP[0], EP[0]]);
  assert.deepStrictEqual(ev.results, ['ב']);
});

test('429 בלי Retry-After: שגיאה, בלי endpoint אחר', async () => {
  const { m, ev, calls } = setup(() => stream([resp(429)]));
  m.request({ text: 'א', genre: 'modern' });
  for (let i = 0; i < 8; i++) await tick();
  assert.strictEqual(calls.length, 1); assert.strictEqual(ev.errors[0].status, 429);
});

test('תשובה מעל התקרה: too_large, סוגר זרם, בלי ניסיון נוסף', async () => {
  const s = stream([resp(), data('x'.repeat(60)), data('x'.repeat(60))]);
  const { m, ev, calls } = setup(() => s, { maxResponse: 100 });
  m.request({ text: 'א', genre: 'modern' });
  for (let i = 0; i < 10; i++) await tick();
  assert.strictEqual(ev.errors[0].code, 'too_large');
  assert.strictEqual(calls.length, 1); assert.ok(s.returned);
});

test('JSON פגום / data חסר: bad_response בלי fallback', async () => {
  for (const body of ['{{', '{}', '{"data":[]}']) {
    const { m, ev, calls } = setup(() => stream([resp(), data(body)]));
    m.request({ text: 'א', genre: 'modern' });
    for (let i = 0; i < 8; i++) await tick();
    assert.strictEqual(ev.errors[0].code, 'bad_response', body);
    assert.strictEqual(calls.length, 1);
  }
});

test('timeout בכותרות: deadline כולל כולל fallback, בלי טיימרים תלויים', async () => {
  const { m, ev, calls, clock } = setup(() => stream([], { hang: true }));
  m.request({ text: 'א', genre: 'modern' });
  await tick();
  clock.advance(25000);                    // ניסיון ראשון פג
  for (let i = 0; i < 6; i++) await tick();
  assert.strictEqual(calls.length, 2);
  assert.ok(calls[1].timeoutMs <= 20000, 'נשאר רק הזמן שנותר: ' + calls[1].timeoutMs);
  clock.advance(20000);
  for (let i = 0; i < 6; i++) await tick();
  assert.strictEqual(ev.errors[0].code, 'timeout');
  assert.strictEqual(clock.live, 0);
  assert.strictEqual(m.busy, false);
});

test('timeout באמצע body', async () => {
  const s = stream([resp(), data('{"da')], { hang: true });
  const { m, ev, clock } = setup(() => s);
  m.request({ text: 'א', genre: 'modern' });
  for (let i = 0; i < 4; i++) await tick();
  clock.advance(25000);
  for (let i = 0; i < 4; i++) await tick();
  assert.ok(s.returned);
  clock.advance(20000);
  for (let i = 0; i < 8; i++) await tick();
  assert.strictEqual(ev.errors[0].code, 'timeout');
});

test('forbidden מהגשר: בלי fallback', async () => {
  const { m, ev, calls } = setup(() => ({ iter: { [Symbol.asyncIterator]() { return this; },
    next() { return Promise.reject(new Error('error.forbidden')); } } }));
  m.request({ text: 'א', genre: 'modern' });
  for (let i = 0; i < 8; i++) await tick();
  assert.strictEqual(ev.errors[0].code, 'forbidden'); assert.strictEqual(calls.length, 1);
});

test('50 מחזורי ניקוד/ניקוד: אין תור או טיימרים שנשארים', async () => {
  const { m, ev, clock } = setup(() => stream([resp(), data(okJson(['א']))]));
  for (let i = 0; i < 50; i++) {
    m.request({ text: 'מחזור' + i, genre: 'modern' });
    for (let j = 0; j < 6; j++) await tick();
    if (i % 2) m.cancel();
  }
  assert.strictEqual(ev.results.length, 50);
  assert.strictEqual(m.busy, false); assert.strictEqual(clock.live, 0);
});

test('קלט לא תקין לא יוצר בקשה', () => {
  const { m, calls } = setup(() => stream([]));
  assert.strictEqual(m.request({ text: 'א'.repeat(5001) }).status, 'invalid');
  assert.strictEqual(m.request({ text: 12 }).status, 'invalid');
  assert.strictEqual(calls.length, 0);
});

test('מצב שחזור: מבנה, גבול 64KiB, ללא קיצוץ שקט', () => {
  const ok = C.buildState({ input: 'א', genre: 'talmud', result: { input: 'א', genre: 'talmud', text: 'אָ' } });
  assert.ok(ok.state && !ok.omittedResult);
  const big = C.buildState({ input: 'א', genre: 'modern', result: { input: 'א', genre: 'modern', text: 'ב'.repeat(40000) } });
  assert.ok(big.omittedResult && big.state.result === null);
  assert.strictEqual(C.emptyState('modern').result, null);
  const G = ['modern', 'talmud'];
  assert.strictEqual(C.parseState(null, G), null);
  assert.strictEqual(C.parseState({ v: 99 }, G), null);
  assert.strictEqual(C.parseState({ v: 1, input: 5 }, G), null);
  const p = C.parseState(ok.state, G);
  assert.deepStrictEqual([p.input, p.genre, p.result.text], ['א', 'talmud', 'אָ']);
});

test('saver: כתיבה אחת בכל רגע, כשל משאיר חי, והעדכון האחרון נשמר', async () => {
  let n = 0, fail = true, latest = 'a'; const saved = [];
  const s = C.createStateSaver({
    save: async st => { n++; if (fail) throw new Error('x'); saved.push(st.input); },
    getState: () => ({ input: latest, genre: 'modern', result: null })
  });
  await s.flush(); assert.strictEqual(s.lastOk, false);
  fail = false; latest = 'b';
  const p = s.flush(); latest = 'c'; const q = s.flush();
  await p; await q;
  assert.strictEqual(s.lastOk, true);
  assert.strictEqual(saved[saved.length - 1], 'c');
});

/* ── תוצאה אחרונה בזיכרון (סעיף 11) ── */
const okStream = w => stream([resp(), data(okJson([w]))]);

test('cache: חזרה זהה אינה שולחת POST; ז\'אנר אחר, force ו-Clear כן', async () => {
  const { m, ev, calls } = setup(() => okStream('שָׁלוֹם'));
  m.request({ text: 'שלום', genre: 'modern' });
  for (let i = 0; i < 10; i++) await tick();
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(m.request({ text: 'שלום', genre: 'modern' }).status, 'cached');
  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual(ev.results, ['שָׁלוֹם', 'שָׁלוֹם']);
  // ז'אנר שונה: חישוב חדש
  assert.strictEqual(m.request({ text: 'שלום', genre: 'talmud' }).status, 'started');
  for (let i = 0; i < 10; i++) await tick();
  assert.strictEqual(calls.length, 2);
  // force: חישוב חדש גם כשיש cache
  assert.strictEqual(m.request({ text: 'שלום', genre: 'talmud', force: true }).status, 'started');
  for (let i = 0; i < 10; i++) await tick();
  assert.strictEqual(calls.length, 3);
  // Clear משחרר את ה-cache
  m.cancel();
  assert.strictEqual(m.request({ text: 'שלום', genre: 'talmud' }).status, 'started');
});

test('cache: תוקף מוגבל, ורק תוצאה אחת נשמרת', async () => {
  const { m, clock, calls } = setup(() => okStream('א'));
  m.request({ text: 'א', genre: 'modern' });
  for (let i = 0; i < 10; i++) await tick();
  m.request({ text: 'ב', genre: 'modern' });
  for (let i = 0; i < 10; i++) await tick();
  assert.strictEqual(calls.length, 2);
  // 'א' כבר אינו שמור (רק האחרונה)
  assert.strictEqual(m.request({ text: 'א', genre: 'modern' }).status, 'started');
  for (let i = 0; i < 10; i++) await tick();
  clock.advance(C.LIMITS.CACHE_TTL_MS + 1);
  assert.strictEqual(m.request({ text: 'א', genre: 'modern' }).status, 'started');
});

test('cache: שגיאה לא נשמרת ולא מוצגת תוצאה ישנה', async () => {
  let n = 0;
  const { m, calls } = setup(() => (n++ === 0 ? stream([resp(400)]) : okStream('א')));
  m.request({ text: 'א', genre: 'modern' });
  for (let i = 0; i < 10; i++) await tick();
  assert.strictEqual(m.request({ text: 'א', genre: 'modern' }).status, 'started');
});
