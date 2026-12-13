import fs from 'fs';
import crypto from 'crypto';
const src = fs.readFileSync(new URL('../functions/api/license.js', import.meta.url), 'utf8').replace('__PRODUCT_ID__', 'pdt_TEST').replace(/const PRODUCT_ID = "pdt_[A-Za-z0-9]+";/, 'const PRODUCT_ID = "pdt_TEST";');
const mod = await import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'));
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
let fails = 0;
const check = (ok, ...msg) => { if (!ok) fails++; console.log(ok ? 'ok' : 'FAIL', ...msg); };

// Strict stand-in for the shared D1 database: only the exact schema is accepted (lic_inst.inst, lic_key.k);
// anything else (key_hash, a wrong column or table) throws like D1 does. Errors are also kept, because the
// function swallows database errors and would otherwise hide a wrong column.
function mockDB() {
  const SCHEMA = { lic_inst: ['inst', 'product'], lic_key: ['k', 'product'] };
  const tables = { lic_inst: new Map(), lic_key: new Map() }, errors = [], created = new Set();
  const fail = m => { errors.push(m); throw new Error(m); };
  const prepare = sql => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/key_hash/i.test(s)) fail('no such column: key_hash');
    let m, run;
    if ((m = /^CREATE TABLE IF NOT EXISTS (\w+) \((\w+) TEXT PRIMARY KEY, (\w+) TEXT NOT NULL\)$/.exec(s))) {
      const [, t, a, b] = m;
      if (!SCHEMA[t] || SCHEMA[t][0] !== a || SCHEMA[t][1] !== b) fail(`no such column: ${t}(${a}, ${b})`);
      run = () => { created.add(t); };
    } else if ((m = /^INSERT OR REPLACE INTO (\w+) \((\w+), (\w+)\) VALUES \(\?1, \?2\)$/.exec(s))) {
      const [, t, a, b] = m;
      if (!SCHEMA[t] || SCHEMA[t][0] !== a || SCHEMA[t][1] !== b) fail(`no such column: ${t}(${a}, ${b})`);
      run = args => { if (!created.has(t)) fail('no such table: ' + t); tables[t].set(args[0], args[1]); };
    } else if ((m = /^SELECT product FROM (\w+) WHERE (\w+) = \?1$/.exec(s))) {
      const [, t, a] = m;
      if (!SCHEMA[t] || SCHEMA[t][0] !== a) fail(`no such column: ${t}.${a}`);
      run = args => { if (!created.has(t)) fail('no such table: ' + t); return tables[t].has(args[0]) ? { product: tables[t].get(args[0]) } : null; };
    } else fail('unexpected SQL: ' + s);
    let args = [];
    const stmt = { bind: (...a) => { args = a; return stmt; }, run: async () => { run(args); return { success: true }; }, first: async () => run(args) ?? null };
    return stmt;
  };
  return { prepare, tables, errors };
}

// One request against a scripted Dodo. replies: {activate|validate|deactivate: [status, body]}.
async function call(input, replies, { env = {}, headers = {}, raw } = {}) {
  const sent = [];
  globalThis.fetch = async (url, init) => {
    const action = url.split('/').pop(); sent.push({ action, body: JSON.parse(init.body), signal: init.signal });
    const [st, body] = replies[action] || [500, {}];
    return new Response(JSON.stringify(body), { status: st });
  };
  const res = await mod.onRequestPost({ env, request: new Request('https://bottobook.example/api/license', { method: 'POST', headers, body: raw ?? JSON.stringify(input) }) });
  const j = await res.json();
  return { status: res.status, j, sent };
}
const noLeak = j => !JSON.stringify(j).includes('@');

// The original cases (no DB binding).
const cases = [
  [{ action: 'activate', license_key: 'K' }, { activate: [201, { id: 'lki_1', product: { product_id: 'pdt_TEST' }, customer: { email: 'x@y.z' } }] }, 200, true],
  [{ action: 'activate', license_key: 'K' }, { activate: [201, { id: 'lki_1', product: { product_id: 'pdt_OTHER' } }], deactivate: [200, {}] }, 403, false],
  [{ action: 'activate', license_key: 'K' }, { activate: [422, {}] }, 422, false],
  [{ action: 'activate', license_key: 'K' }, { activate: [404, {}] }, 404, false],
  [{ action: 'validate', license_key: 'K', instance_id: 'lki_1' }, { validate: [200, { valid: true }] }, 200, true],
  [{ action: 'validate', license_key: 'K', instance_id: 'lki_1' }, { validate: [200, { valid: false }] }, 200, false],
  [{ action: 'delete', license_key: 'K' }, {}, 400, false],
];
for (const [input, replies, wantStatus, wantOk] of cases) {
  const { status, j, sent } = await call(input, replies);
  check(status === wantStatus && j.ok === wantOk && noLeak(j), input.action, '->', status, JSON.stringify(j), sent.map(s => s.action).join(','));
}

// Every Dodo call carries a timeout signal.
{ const { sent } = await call({ action: 'validate', license_key: 'K' }, { validate: [200, { valid: true }] });
  check(sent.length === 1 && sent[0].signal instanceof AbortSignal, 'dodo fetch has an AbortSignal'); }
// Dodo unreachable (e.g. the 8 s timeout fired) -> 502.
{ globalThis.fetch = async () => { throw new DOMException('timed out', 'TimeoutError'); };
  const res = await mod.onRequestPost({ env: {}, request: new Request('https://bottobook.example/api/license', { method: 'POST', body: JSON.stringify({ action: 'validate', license_key: 'K' }) }) });
  check(res.status === 502 && (await res.json()).error === 'unreachable', 'timeout -> 502 unreachable'); }

// Origin / Sec-Fetch-Site.
{ const r = await call({ action: 'validate', license_key: 'K' }, { validate: [200, { valid: true }] }, { headers: { origin: 'https://evil.example' } });
  check(r.status === 403 && r.j.error === 'forbidden' && r.sent.length === 0, 'foreign Origin -> 403, Dodo not called'); }
{ const r = await call({ action: 'validate', license_key: 'K' }, { validate: [200, { valid: true }] }, { headers: { 'sec-fetch-site': 'cross-site' } });
  check(r.status === 403 && r.j.error === 'forbidden' && r.sent.length === 0, 'Sec-Fetch-Site cross-site -> 403'); }
{ const r = await call({ action: 'validate', license_key: 'K' }, { validate: [200, { valid: true }] }, { headers: { origin: 'https://bottobook.example', 'sec-fetch-site': 'same-origin' } });
  check(r.status === 200 && r.j.ok === true, 'same origin -> 200'); }

// Body over 2 KB.
{ const r = await call(null, {}, { raw: JSON.stringify({ action: 'validate', license_key: 'K', pad: 'x'.repeat(2100) }) });
  check(r.status === 413 && r.j.error === 'too_large' && r.sent.length === 0, 'body > 2000 bytes -> 413'); }
{ const r = await call(null, {}, { raw: 'not json' });
  check(r.status === 400, 'bad JSON -> 400'); }

// With the strict D1 stand-in.
{ // Successful activation stores the instance and the SHA-256 of the key in column k, never the raw key.
  const DB = mockDB();
  const r = await call({ action: 'activate', license_key: 'GOOD-KEY' }, { activate: [201, { id: 'lki_ok', product: { product_id: 'pdt_TEST' } }] }, { env: { DB } });
  check(r.status === 200 && r.j.ok && r.j.id === 'lki_ok', 'activate ok');
  check(DB.tables.lic_inst.get('lki_ok') === 'pdt_TEST', 'lic_inst(inst) recorded');
  check(DB.tables.lic_key.get(sha('GOOD-KEY')) === 'pdt_TEST', 'lic_key(k) recorded as sha256 hex');
  check(![...DB.tables.lic_key.keys()].includes('GOOD-KEY'), 'raw key not stored');
  check(DB.errors.length === 0, 'no DB errors', DB.errors.join('; '));
  const v = await call({ action: 'validate', license_key: 'GOOD-KEY', instance_id: 'lki_ok' }, { validate: [200, { valid: true }] }, { env: { DB } });
  check(v.status === 200 && v.j.ok === true, 'validate own instance -> 200');
}
{ // Wrong product: the activation is rolled back at Dodo, the key is remembered, and a retry never reaches Dodo.
  const DB = mockDB();
  const r = await call({ action: 'activate', license_key: 'FOREIGN' }, { activate: [201, { id: 'lki_x', product: { product_id: 'pdt_OTHER' } }], deactivate: [200, {}] }, { env: { DB } });
  const de = r.sent.find(s => s.action === 'deactivate');
  check(r.status === 403 && r.j.error === 'wrong_product', 'wrong product -> 403');
  check(de && de.body.license_key === 'FOREIGN' && de.body.license_key_instance_id === 'lki_x', 'wrong product -> deactivate called with the new instance');
  check(DB.tables.lic_key.get(sha('FOREIGN')) === 'pdt_OTHER', 'foreign key recorded in lic_key(k)');
  check(!DB.tables.lic_inst.has('lki_x'), 'foreign instance not recorded as ours');
  const again = await call({ action: 'activate', license_key: 'FOREIGN' }, { activate: [201, { id: 'lki_y', product: { product_id: 'pdt_OTHER' } }] }, { env: { DB } });
  check(again.status === 403 && again.j.error === 'wrong_product' && again.sent.length === 0, 'retry blocked before Dodo');
  // Key-only validate of the foreign key.
  const v = await call({ action: 'validate', license_key: 'FOREIGN' }, { validate: [200, { valid: true }] }, { env: { DB } });
  check(v.status === 403 && v.j.error === 'wrong_product', 'key-only validate of foreign key -> 403');
  // Validate with an unknown instance but a foreign key -> still 403.
  const v2 = await call({ action: 'validate', license_key: 'FOREIGN', instance_id: 'lki_unknown' }, { validate: [200, { valid: true }] }, { env: { DB } });
  check(v2.status === 403 && v2.j.error === 'wrong_product', 'unknown instance + foreign key -> 403');
  check(DB.errors.length === 0, 'no DB errors', DB.errors.join('; '));
}
{ // Deactivate failing (network) still answers wrong_product.
  const DB = mockDB();
  globalThis.fetch = async url => { if (url.endsWith('deactivate')) throw new Error('down'); return new Response(JSON.stringify({ id: 'lki_z', product: { product_id: 'pdt_OTHER' } }), { status: 201 }); };
  const res = await mod.onRequestPost({ env: { DB }, request: new Request('https://bottobook.example/api/license', { method: 'POST', body: JSON.stringify({ action: 'activate', license_key: 'F2' }) }) });
  check(res.status === 403 && (await res.json()).error === 'wrong_product', 'deactivate failure -> still 403 wrong_product');
}
{ // Instance bound to another product -> 403, even though Dodo says valid.
  const DB = mockDB();
  await DB.prepare('CREATE TABLE IF NOT EXISTS lic_inst (inst TEXT PRIMARY KEY, product TEXT NOT NULL)').run();
  await DB.prepare('INSERT OR REPLACE INTO lic_inst (inst, product) VALUES (?1, ?2)').bind('lki_other', 'pdt_OTHER').run();
  const v = await call({ action: 'validate', license_key: 'K', instance_id: 'lki_other' }, { validate: [200, { valid: true }] }, { env: { DB } });
  check(v.status === 403 && v.j.error === 'wrong_product', 'instance of another product -> 403');
}
{ // Legacy buyer (activated 2 Dec, before lic_key existed): no rows at all -> still 200, with and without instance.
  const DB = mockDB();
  const a = await call({ action: 'validate', license_key: 'LEGACY', instance_id: 'lki_legacy' }, { validate: [200, { valid: true }] }, { env: { DB } });
  const b = await call({ action: 'validate', license_key: 'LEGACY' }, { validate: [200, { valid: true }] }, { env: { DB } });
  check(a.status === 200 && a.j.ok === true && b.status === 200 && b.j.ok === true, 'legacy buyer without records -> 200');
  // A legacy buyer re-activating on a new browser gets recorded normally.
  const c = await call({ action: 'activate', license_key: 'LEGACY' }, { activate: [201, { id: 'lki_new', product: { product_id: 'pdt_TEST' } }] }, { env: { DB } });
  check(c.status === 200 && DB.tables.lic_key.get(sha('LEGACY')) === 'pdt_TEST', 'legacy re-activation recorded');
  check(DB.errors.length === 0, 'no DB errors', DB.errors.join('; '));
}
{ // The strict mock really rejects the wrong column name.
  const DB = mockDB();
  let threw = false; try { DB.prepare('SELECT product FROM lic_key WHERE key_hash = ?1'); } catch (e) { threw = /no such column/.test(e.message); }
  check(threw, 'mock rejects key_hash');
  // And the function source never mentions it.
  check(!/key_hash/.test(src), 'license.js does not use key_hash');
}

console.log(fails ? `${fails} FAILED` : 'all license tests passed');
if (fails) process.exit(1);
