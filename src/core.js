/* ═══════════════════════════════════════════════════════════════
   core.js — לוגיקת הניקוד, ללא DOM וללא תלות בגשר אוצריא.
   ───────────────────────────────────────────────────────────────
   הקובץ נטען בדפדפן (window.NikudCore) וגם ב-Node (בדיקות ב-test/).
   כל התלויות מוזרקות: call (הגשר), now ו-timer (שעון), ולכן אפשר
   לבדוק תחרות, ביטול ותקציב זמן בדטרמיניזם מול mocks.

   יחידות מידה:
     - אורך קלט:    יחידות UTF-16 של המחרוזת (String.length), כמו maxlength
                    בשדה הטקסט. אין קיצוץ שקט: קלט גדול נדחה.
     - גוף תשובה:   יחידות UTF-16 מצטברות (chunk.body.length), לא bytes.
   ═══════════════════════════════════════════════════════════════ */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NikudCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ── קבועים (יעדי עבודה — עד לאימות מדידה על חומרת ייחוס) ── */
  var LIMITS = {
    MAX_INPUT: 5000,             // יחידות UTF-16
    MAX_RESPONSE: 6000000,       // יחידות UTF-16 מצטברות לתשובה תקינה
    ERROR_BODY_PREFIX: 2000,     // כמה מגוף שגיאת HTTP נקרא לאבחון
    TOTAL_BUDGET_MS: 45000,      // deadline אחד לכל הפעולה, כולל fallback והמתנה
    ATTEMPT_MS: 25000,           // תקרה לניסיון בודד (משאירה זמן ל-fallback)
    MAX_RETRY_AFTER_MS: 10000,   // המתנה מרבית שנכבד ב-429
    STATE_MAX_BYTES: 65536,      // מגבלת המארח ל-setRestoreState (UTF-8)
    CACHE_TTL_MS: 300000         // תוקף התוצאה האחרונה בזיכרון (5 דקות)
  };

  /* גרסת צורת הבקשה לשרת (כל הפרמטרים הקבועים ב-attempt). חלק ממפתח
     ה-cache: שינוי בפרמטר שמשפיע על הפלט חייב להעלות אותה. */
  var REQUEST_SHAPE = 'v1';

  var METEG_OR_PIPE = /[|ֽ]/g;   // '|' ומתג — regex קבוע ולא בכל token

  function NikudError(code, message, extra) {
    var e = new Error(message || code);
    e.name = 'NikudError';
    e.code = code;
    if (extra) for (var k in extra) e[k] = extra[k];
    return e;
  }

  /* ── קלט ── */
  function validateInput(text) {
    if (typeof text !== 'string') return { ok: false, reason: 'empty' };
    var t = text.trim();
    if (!t) return { ok: false, reason: 'empty' };
    if (t.length > LIMITS.MAX_INPUT) return { ok: false, reason: 'too_long' };
    return { ok: true, text: t };
  }

  /* ── תשובה: אימות קל + חילוץ (זהה ל-extract_word ב-nakdan.py) ── */
  function extractNiqqud(data) {
    if (!Array.isArray(data) || data.length === 0) {
      throw NikudError('bad_response', 'data');
    }
    var out = '';
    for (var i = 0; i < data.length; i++) {
      var item = data[i];
      if (!item || typeof item !== 'object') throw NikudError('bad_response', 'item');
      var nk = item.nakdan;
      var options = nk && typeof nk === 'object' ? nk.options : undefined;
      if (options !== undefined && options !== null && !Array.isArray(options)) {
        throw NikudError('bad_response', 'options');
      }
      if (options && options.length > 0) {
        var first = options[0];
        if (!first || typeof first.w !== 'string') throw NikudError('bad_response', 'w');
        out += first.w.replace(METEG_OR_PIPE, '');
      } else {
        var w = nk && typeof nk === 'object' ? nk.word : undefined;
        if (typeof w === 'string' && w) out += w;
        else if (typeof item.str === 'string') out += item.str;
        else if (w !== undefined && typeof w !== 'string') throw NikudError('bad_response', 'word');
      }
    }
    return out;
  }

  function parseResponse(body, inputText) {
    var json;
    try { json = JSON.parse(body); } catch (e) { throw NikudError('bad_response', 'json'); }
    if (!json || typeof json !== 'object') throw NikudError('bad_response', 'json');
    var text = extractNiqqud(json.data);
    if (inputText && inputText.trim() && !text.trim()) throw NikudError('bad_response', 'empty');
    return text;
  }

  function headerValue(headers, name) {
    if (!headers || typeof headers !== 'object') return null;
    var want = name.toLowerCase();
    for (var k in headers) {
      if (k.toLowerCase() === want) return headers[k];
    }
    return null;
  }

  function parseRetryAfter(v, nowMs) {
    if (v == null) return null;
    var s = String(v).trim();
    if (/^\d+$/.test(s)) return parseInt(s, 10) * 1000;
    var d = Date.parse(s);
    if (!isNaN(d)) return Math.max(0, d - nowMs);
    return null;
  }

  /* שגיאה שהגיעה מהגשר (לא מאיתנו) -> קוד פנימי */
  function wrapBridgeError(e) {
    if (e && e.name === 'NikudError') return e;
    var raw = String((e && (e.code || e.message)) || e || '');
    if (/permission_denied|forbidden|invalid_params/i.test(raw)) {
      return NikudError('forbidden', raw);
    }
    if (/timeout/i.test(raw)) return NikudError('timeout', raw);
    return NikudError('network', raw);
  }

  /* טבלת החלטה: סוג כשל -> fatal | transient | rate
       http 429                 rate       (כיבוד Retry-After, אותו endpoint, פעם אחת)
       http 408 / 5xx           transient  (fallback יחיד לשרת השני)
       timeout / network        transient
       http 400/401/403/404/413/422/אחר, forbidden, too_large,
       bad_response, cancelled  fatal      (בלי ניסיון נוסף) */
  function classify(e) {
    switch (e.code) {
      case 'http':
        if (e.status === 429) return 'rate';
        if (e.status === 408 || e.status >= 500) return 'transient';
        return 'fatal';
      case 'timeout':
      case 'network':
        return 'transient';
      default:
        return 'fatal';
    }
  }

  function defaultTimer(ms, fn) {
    var id = setTimeout(fn, ms);
    return function () { clearTimeout(id); };
  }

  function closeIterator(it) {
    try {
      var r = it && typeof it.return === 'function' ? it.return() : null;
      if (r && typeof r.catch === 'function') r.catch(function () {});
    } catch (e) { /* ignore */ }
  }

  /* בקרת הפסקה לשלב המתנה בודד: המתנה ל-next() / שינה, שאפשר
     להפיל מבחוץ (ביטול / timeout) בלי להשאיר Promise תלוי. */
  function makeCtl() {
    return {
      err: null, reject: null,
      abort: function (e) {
        if (!this.err) this.err = e;
        if (this.reject) this.reject(e);
      },
      wait: function (promise) {
        var self = this;
        if (self.err) return Promise.reject(self.err);
        return new Promise(function (res, rej) {
          self.reject = rej;
          promise.then(res, rej);
        });
      }
    };
  }

  /* ═══════════════════════════════
     מנהל פעולת ניקוד יחיד
     ═══════════════════════════════ */
  function createManager(cfg) {
    var call      = cfg.call;
    var endpoints = cfg.endpoints;
    var apiKey    = cfg.apiKey;
    var now       = cfg.now   || Date.now;
    var timer     = cfg.timer || defaultTimer;
    var hooks     = cfg.hooks || {};
    var budgetMs  = cfg.budgetMs  || LIMITS.TOTAL_BUDGET_MS;
    var attemptMs = cfg.attemptMs || LIMITS.ATTEMPT_MS;
    var maxResp   = cfg.maxResponse || LIMITS.MAX_RESPONSE;

    var seq = 0;
    var current = null;   // הפעולה הלוגית הפעילה (כולל כזו שבוטלה וטרם נסגרה)
    var pending = null;   // בקשה ממתינה אחת: הבחירה החדשה ביותר
    var stats = { started: 0, attempts: 0, cacheHits: 0 };
    /* תוצאה אחרונה אחת בלבד (טקסט סופי, לא raw JSON), עם תוקף.
       מפתח = צורת בקשה + ז'אנר + טקסט. מתנקה ב-cancel (Clear) וב-force. */
    var last = null;   // { key, text, at }

    function fire(name, a, b) {
      try { if (hooks[name]) hooks[name](a, b); } catch (e) { /* UI לא מפיל את המנהל */ }
    }
    function live(op) { return op === current && !op.cancelled; }

    function makeKey(text, genre) { return genre + '\n' + text; }

    function request(req) {
      var v = validateInput(req && req.text);
      if (!v.ok) return { status: 'invalid', reason: v.reason };
      var genre = (req && req.genre) || 'modern';
      var key = makeKey(v.text, genre);

      if (req && req.force) last = null;       // חישוב חדש לפי דרישה
      if (last && now() - last.at > LIMITS.CACHE_TTL_MS) last = null;
      if (last && last.key === key && !(current && !current.cancelled && current.key === key)) {
        // בחירה אחרונה מנצחת: מבטלים פעולה אחרת, מחזירים את התוצאה בלי POST
        pending = null;
        if (current && !current.cancelled) cancelOp(current);
        stats.cacheHits++;
        fire('onResult', { id: ++seq, text: v.text, genre: genre, cached: true }, last.text);
        return { status: 'cached' };
      }

      if (current && !current.cancelled && current.key === key) {
        pending = null;                       // הבחירה האחרונה היא הפעילה
        return { status: 'joined', id: current.id };
      }
      if (current) {
        if (pending && pending.key === key) return { status: 'queued' };
        pending = { text: v.text, genre: genre, key: key };
        if (!current.cancelled) cancelOp(current);
        return { status: 'queued' };
      }
      start({ text: v.text, genre: genre, key: key });
      return { status: 'started', id: current.id };
    }

    function cancelOp(op) {
      if (op.cancelled) return;
      op.cancelled = true;
      if (op.ctl) op.ctl.abort(NikudError('cancelled'));
    }

    /* ביטול מלא: הפעולה הפעילה והבקשה הממתינה */
    function cancel() {
      pending = null;
      last = null;
      if (current) cancelOp(current);
    }

    function start(r) {
      var op = { id: ++seq, key: r.key, text: r.text, genre: r.genre,
                 cancelled: false, ctl: null };
      current = op;
      stats.started++;
      fire('onStart', op);
      execute(op).then(function (text) {
        if (live(op)) {
          last = { key: op.key, text: text, at: now() };
          fire('onResult', op, text);
        }
      }, function (err) {
        if (live(op) && !(err && err.code === 'cancelled')) fire('onError', op, err);
      }).then(function () {
        current = null;
        if (pending) {
          var p = pending; pending = null;
          start(p);
        } else {
          fire('onIdle');
        }
      });
    }

    function sleep(op, ms) {
      var ctl = makeCtl(); op.ctl = ctl;
      var clear;
      var p = new Promise(function (res) { clear = timer(ms, res); });
      return ctl.wait(p).then(function () { clear(); }, function (e) { clear(); throw e; });
    }

    function attempt(op, url, timeoutMs, deadlineAt) {
      if (op.cancelled) return Promise.reject(NikudError('cancelled'));
      stats.attempts++;
      var ctl = makeCtl(); op.ctl = ctl;
      var guard = timer(timeoutMs, function () { ctl.abort(NikudError('timeout')); });
      var it = null, finished = false;
      var requestBody = JSON.stringify({
        task: 'nakdan', data: op.text, genre: op.genre,
        addmorph: true, keepmetagim: true, useTokenization: true,
        keepqq: false, nodageshdefmem: false, patachma: false,
        matchpartial: true, userData: 'gave permission'
      });

      return (async function () {
        try {
          var iterable;
          try {
            iterable = call('network.fetchStream', {
              url: url, method: 'POST',
              headers: { 'Content-Type': 'application/json;charset=UTF-8', 'apiKey': apiKey },
              body: requestBody,
              timeoutMs: Math.max(1, Math.floor(timeoutMs))
            });
            it = iterable[Symbol.asyncIterator]();
          } catch (e) { throw wrapBridgeError(e); }

          var meta = null, body = '', units = 0, errPrefix = '';
          for (;;) {
            var step;
            try { step = await ctl.wait(it.next()); }
            catch (e) { throw wrapBridgeError(e); }
            if (step.done) { finished = true; break; }
            var chunk = step.value;
            if (!chunk || typeof chunk !== 'object') throw NikudError('bad_response', 'chunk');
            if (chunk.type === 'response') {
              if (meta) throw NikudError('bad_response', 'meta');
              meta = chunk;
              if (!meta.ok) continue;         // גוף שגיאה: רק prefix, ראו להלן
            } else if (chunk.type === 'data') {
              if (!meta) throw NikudError('bad_response', 'order');
              if (typeof chunk.body !== 'string') throw NikudError('bad_response', 'body');
              if (!meta.ok) {
                errPrefix += chunk.body;
                if (errPrefix.length >= LIMITS.ERROR_BODY_PREFIX) break;
                continue;
              }
              units += chunk.body.length;
              if (units > maxResp) throw NikudError('too_large', 'response');
              body += chunk.body;
            }
          }
          if (!meta) throw NikudError('bad_response', 'no response');
          if (!meta.ok) {
            var ra = parseRetryAfter(headerValue(meta.headers, 'retry-after'), now());
            throw NikudError('http', 'http ' + meta.status, {
              status: meta.status,
              snippet: errPrefix.slice(0, 200),
              retryAfterMs: ra
            });
          }
          var text = parseResponse(body, op.text);
          body = null;
          return text;
        } finally {
          guard();
          if (!finished) closeIterator(it);   // יציאה/שגיאה/ביטול: סוגרים את הזרם
          if (op.ctl === ctl) op.ctl = null;
        }
      })();
    }

    async function execute(op) {
      var deadline = now() + budgetMs;
      var idx = 0, rateRetried = false;
      for (;;) {
        if (op.cancelled) throw NikudError('cancelled');
        var remaining = deadline - now();
        if (remaining <= 0) throw NikudError('timeout', 'deadline');
        try {
          return await attempt(op, endpoints[idx], Math.min(remaining, attemptMs), deadline);
        } catch (e0) {
          var e = wrapBridgeError(e0);
          if (op.cancelled || e.code === 'cancelled') throw NikudError('cancelled');
          var kind = classify(e);
          if (kind === 'rate' && !rateRetried && e.retryAfterMs != null &&
              e.retryAfterMs <= LIMITS.MAX_RETRY_AFTER_MS &&
              e.retryAfterMs < deadline - now()) {
            rateRetried = true;
            await sleep(op, e.retryAfterMs);   // אותו endpoint: לא עוקפים הגבלה
            continue;
          }
          if (kind === 'transient' && idx + 1 < endpoints.length) { idx++; continue; }
          throw e;
        }
      }
    }

    return {
      request: request,
      cancel: cancel,
      get busy() { return !!current || !!pending; },
      get stats() { return { started: stats.started, attempts: stats.attempts, cacheHits: stats.cacheHits }; }
    };
  }

  /* ═══════════════════════════════
     מצב שחזור (plugin.setRestoreState)
     ═══════════════════════════════ */
  var STATE_VERSION = 1;

  function utf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str).length;
    return Buffer.byteLength(str, 'utf8');
  }

  function emptyState(genre) {
    return { v: STATE_VERSION, input: '', genre: genre || 'modern', result: null };
  }

  /* result = { input, genre, text } — התוצאה קשורה לקלט/סגנון שיצרו אותה.
     חריגה מהתקרה: מוותרים על התוצאה (ניתנת ליצירה מחדש); אין קיצוץ טקסט. */
  function buildState(s) {
    var st = { v: STATE_VERSION, input: s.input || '', genre: s.genre || 'modern',
               result: s.result || null };
    var json = JSON.stringify(st);
    if (utf8Bytes(json) <= LIMITS.STATE_MAX_BYTES) return { state: st, omittedResult: false };
    if (st.result) {
      st.result = null;
      json = JSON.stringify(st);
      if (utf8Bytes(json) <= LIMITS.STATE_MAX_BYTES) return { state: st, omittedResult: true };
    }
    return { state: null, omittedResult: true };
  }

  function parseState(raw, validGenres) {
    if (!raw || typeof raw !== 'object' || raw.v !== STATE_VERSION) return null;
    if (typeof raw.input !== 'string' || raw.input.length > LIMITS.MAX_INPUT) return null;
    var genre = validGenres.indexOf(raw.genre) >= 0 ? raw.genre : 'modern';
    var result = null;
    var r = raw.result;
    if (r && typeof r === 'object' && typeof r.text === 'string' &&
        typeof r.input === 'string' && typeof r.genre === 'string' &&
        validGenres.indexOf(r.genre) >= 0 && r.input.length <= LIMITS.MAX_INPUT) {
      result = { input: r.input, genre: r.genre, text: r.text };
    }
    return { input: raw.input, genre: genre, result: result };
  }

  /* שומר מצב: כתיבה אחת בכל רגע, איחוד עדכונים, וטיפול בכשל.
     getState() נקרא בזמן השליחה, כך שתמיד נשמר העדכון האחרון. */
  function createStateSaver(cfg) {
    var save = cfg.save;           // (state) => Promise
    var getState = cfg.getState;   // () => {input, genre, result}
    var onStatus = cfg.onStatus || function () {};
    var inFlight = false, dirty = false, lastOk = true;

    async function flush() {
      if (inFlight) { dirty = true; return; }
      inFlight = true;
      try {
        do {
          dirty = false;
          var built = buildState(getState());
          if (!built.state) { lastOk = false; onStatus({ ok: false, reason: 'too_large' }); continue; }
          try {
            await save(built.state);
            lastOk = true;
            onStatus({ ok: true, omittedResult: built.omittedResult });
          } catch (e) {
            lastOk = false;       // נתוני החי נשארים; ננסה שוב בשינוי הבא
            onStatus({ ok: false, reason: 'rejected', error: e });
          }
        } while (dirty);
      } finally { inFlight = false; }
    }
    return { flush: flush, get lastOk() { return lastOk; } };
  }

  return {
    LIMITS: LIMITS,
    STATE_VERSION: STATE_VERSION,
    NikudError: NikudError,
    validateInput: validateInput,
    extractNiqqud: extractNiqqud,
    parseResponse: parseResponse,
    classify: classify,
    createManager: createManager,
    emptyState: emptyState,
    buildState: buildState,
    parseState: parseState,
    createStateSaver: createStateSaver
  };
});
