'use strict';
// מדידת CPU מקומי בלבד (parse/extract) על fixtures סינתטיים. אין רשת, אין שירות.
// הרצה: node --expose-gc bench/local-bench.js   (זמן שרת ו-WebView אינם נמדדים כאן)
const C = require('../src/core.js');
function fixture(chars) {
  const words = Math.ceil(chars / 5);
  return JSON.stringify({ data: Array.from({ length: words }, (_, i) => ({
    nakdan: { options: Array.from({ length: 4 }, () => ({ w: 'שָׁ|לוֹם\u05BD', morph: { a: 1, b: 'x'.repeat(40) } })) }
  })).concat([{ str: ' ' }]) });
}
for (const n of [100, 1000, 5000]) {
  const body = fixture(n);
  const ts = [];
  for (let i = 0; i < 200; i++) { const t = process.hrtime.bigint(); C.parseResponse(body, 'x'); ts.push(Number(process.hrtime.bigint() - t) / 1e6); }
  ts.sort((a, b) => a - b);
  console.log(`${n} chars: response ${body.length} units, median ${ts[100].toFixed(3)}ms, p95 ${ts[190].toFixed(3)}ms`);
}
