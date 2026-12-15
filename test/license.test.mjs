import fs from 'fs';
import crypto from 'crypto';
import vm from 'node:vm';
const LIVE_PRODUCT = 'pdt_0NsiGNGJQuwqIj9MbEkoP';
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
// The same database with rows already in it: {lic_inst: {id: product}, lic_key: {rawKey: product}}.
async function seededDB({ lic_inst = {}, lic_key = {} }) {
  const DB = mockDB();
  for (const [t, col] of [['lic_inst', 'inst'], ['lic_key', 'k']]) await DB.prepare(`CREATE TABLE IF NOT EXISTS ${t} (${col} TEXT PRIMARY KEY, product TEXT NOT NULL)`).run();
  for (const [inst, product] of Object.entries(lic_inst)) DB.tables.lic_inst.set(inst, product);
  for (const [key, product] of Object.entries(lic_key)) DB.tables.lic_key.set(sha(key), product);
  return DB;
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

// The original cases (no DB binding): activation doesn't need the database, validation can't confirm the product without it.
const cases = [
  [{ action: 'activate', license_key: 'K' }, { activate: [201, { id: 'lki_1', product: { product_id: 'pdt_TEST' }, customer: { email: 'x@y.z' } }] }, 200, true],
  [{ action: 'activate', license_key: 'K' }, { activate: [201, { id: 'lki_1', product: { product_id: 'pdt_OTHER' } }], deactivate: [200, {}] }, 403, false],
  [{ action: 'activate', license_key: 'K' }, { activate: [422, {}] }, 422, false],
  [{ action: 'activate', license_key: 'K' }, { activate: [404, {}] }, 404, false],
  [{ action: 'validate', license_key: 'K', instance_id: 'lki_1' }, { validate: [200, { valid: true }] }, 502, false],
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
{ const DB = await seededDB({ lic_key: { K: 'pdt_TEST' } });
  const r = await call({ action: 'validate', license_key: 'K' }, { validate: [200, { valid: true }] }, { env: { DB }, headers: { origin: 'https://bottobook.example', 'sec-fetch-site': 'same-origin' } });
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
{ // No record of the key: Dodo's "valid" covers every product of the account, so it is refused, with and without an instance.
  const DB = mockDB();
  const a = await call({ action: 'validate', license_key: 'LEGACY', instance_id: 'lki_legacy' }, { validate: [200, { valid: true }] }, { env: { DB } });
  const b = await call({ action: 'validate', license_key: 'LEGACY' }, { validate: [200, { valid: true }] }, { env: { DB } });
  check(a.status === 403 && a.j.ok === false && a.j.error === 'unknown_key', 'unrecorded key with instance -> 403 unknown_key');
  check(b.status === 403 && b.j.ok === false && b.j.error === 'unknown_key', 'unrecorded key alone -> 403 unknown_key');
  // A buyer from before these tables activates again (the page does it by itself), which records the key: validate passes from then on.
  const c = await call({ action: 'activate', license_key: 'LEGACY' }, { activate: [201, { id: 'lki_new', product: { product_id: 'pdt_TEST' } }] }, { env: { DB } });
  check(c.status === 200 && DB.tables.lic_key.get(sha('LEGACY')) === 'pdt_TEST', 'legacy re-activation recorded');
  const d = await call({ action: 'validate', license_key: 'LEGACY', instance_id: 'lki_legacy' }, { validate: [200, { valid: true }] }, { env: { DB } });
  check(d.status === 200 && d.j.ok === true, 'legacy buyer after re-activation -> 200');
  check(DB.errors.length === 0, 'no DB errors', DB.errors.join('; '));
}
{ // The recorded product decides, from the instance first and then from the key.
  const valid = { validate: [200, { valid: true }] };
  const ask = async (rows, input) => call({ action: 'validate', license_key: 'K', ...input }, valid, { env: { DB: await seededDB(rows) } });
  let v = await ask({ lic_inst: { lki_a: 'pdt_TEST' } }, { instance_id: 'lki_a' });
  check(v.status === 200 && v.j.ok === true, 'known lic_inst -> 200');
  v = await ask({ lic_key: { K: 'pdt_TEST' } }, {});
  check(v.status === 200 && v.j.ok === true, 'known lic_key -> 200');
  v = await ask({ lic_key: { K: 'pdt_TEST' } }, { instance_id: 'lki_unrecorded' });
  check(v.status === 200 && v.j.ok === true, 'unrecorded instance + known lic_key -> 200');
  v = await ask({ lic_inst: { lki_f: 'pdt_OTHER' } }, { instance_id: 'lki_f' });
  check(v.status === 403 && v.j.error === 'wrong_product', 'foreign lic_inst -> 403 wrong_product');
  v = await ask({ lic_key: { K: 'pdt_OTHER' } }, {});
  check(v.status === 403 && v.j.error === 'wrong_product', 'foreign lic_key -> 403 wrong_product');
}
{ // Without a working database the product can't be confirmed: 502 "failed" (the page treats it as temporary), never ok.
  const valid = { validate: [200, { valid: true }] }, input = { action: 'validate', license_key: 'K', instance_id: 'lki_a' };
  for (const [name, env] of [['env undefined', null], ['no DB binding', {}]]) {
    const v = await call(input, valid, { env });
    check(v.status === 502 && v.j.ok === false && v.j.error === 'failed', name + ' -> 502 failed');
  }
  const down = { prepare() { throw new Error('D1_ERROR: overloaded'); } };
  const v = await call(input, valid, { env: { DB: down } });
  check(v.status === 502 && v.j.ok === false && v.j.error === 'failed', 'DB error -> 502 failed');
  // One table failing is enough, whichever it is.
  for (const bad of ['lic_inst', 'lic_key']) {
    const good = await seededDB({ lic_inst: { lki_a: 'pdt_TEST' }, lic_key: { K: 'pdt_TEST' } });
    const half = { prepare: sql => { if (sql.startsWith('SELECT') && sql.includes(bad)) throw new Error('D1_ERROR'); return good.prepare(sql); } };
    const w = await call(input, valid, { env: { DB: half } });
    check(w.status === 502 && w.j.error === 'failed', bad + ' lookup error -> 502 failed');
  }
  // Activation still works while the database is down: Dodo names the product itself.
  const act = await call({ action: 'activate', license_key: 'K' }, { activate: [201, { id: 'lki_d', product: { product_id: 'pdt_TEST' } }] }, { env: { DB: down } });
  check(act.status === 200 && act.j.ok === true && act.j.id === 'lki_d', 'activate with DB down -> 200');
}
{ // The strict mock really rejects the wrong column name.
  const DB = mockDB();
  let threw = false; try { DB.prepare('SELECT product FROM lic_key WHERE key_hash = ?1'); } catch (e) { threw = /no such column/.test(e.message); }
  check(threw, 'mock rejects key_hash');
  // And the function source never mentions it.
  check(!/key_hash/.test(src), 'license.js does not use key_hash');
}

// ── The built page ──
// public/index.html is what visitors get, so its real script is run here against a stand-in for the browser.
const built = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const source = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
const scriptOf = h => h.slice(h.indexOf('/*CORE-START*/'), h.lastIndexOf('</script>'));
check(built.includes(`const PRODUCT_ID = "${LIVE_PRODUCT}";`), 'public/index.html has the live product id');
check(fs.readFileSync(new URL('../functions/api/license.js', import.meta.url), 'utf8').includes(`const PRODUCT_ID = "${LIVE_PRODUCT}";`), 'license.js has the live product id');
check(!/__[A-Z][A-Z_]*__/.test(built), 'public/index.html has no placeholder left');
check(scriptOf(source).replaceAll('__PRODUCT_ID__', LIVE_PRODUCT) === scriptOf(built), 'public/index.html runs the same script as src/index.html');

const KEY = 'BTB-KEY-0001', LKEY = 'bottobook.licence';
const jsonOf = (h, id) => h.split(`<script id="${id}" type="application/json">`)[1].split('</script>')[0];
const storage = (init = {}) => { const m = new Map(Object.entries(init)); return { getItem: k => m.has(k) ? m.get(k) : null, setItem: (k, v) => { m.set(k, String(v)); }, removeItem: k => { m.delete(k); } }; };
// Loads the page. saved: what is in localStorage (a raw string, or an object to store as JSON). server(body) answers
// /api/license with [status, body], throws when offline, or returns a promise. local / session can be shared between pages.
function open({ saved, server, search = '', local = storage(), session = storage() } = {}) {
  if (saved !== undefined) local.setItem(LKEY, typeof saved === 'string' ? saved : JSON.stringify(saved));
  const els = {}, on = {}, asked = [], steps = [];
  const listen = (t, f) => { (on[t] ||= []).push(f); };
  const make = () => ({ hidden: false, textContent: '', value: '', innerHTML: '', className: '', style: {}, dataset: {}, classList: { add() {}, remove() {} }, l: {},
    addEventListener(t, f) { this.l[t] = f; }, removeAttribute() {}, querySelector: () => null, focus() {}, select() {}, scrollIntoView() {} });
  const $ = id => els[id] ||= make();
  $('sample').textContent = jsonOf(built, 'sample'); $('sampleChars').textContent = jsonOf(built, 'sampleChars');
  const box = { URLSearchParams, URL, TextEncoder, TextDecoder, setTimeout, clearTimeout, console, localStorage: local, sessionStorage: session, navigator: {},
    location: { origin: 'https://bottobook.example', pathname: '/', search }, history: { replaceState() {} }, addEventListener: listen,
    document: { readyState: 'complete', visibilityState: 'visible', getElementById: $, querySelectorAll: () => [], querySelector: () => null, createElement: make, addEventListener: listen },
    Found: { step: (n, d) => steps.push(n + ':' + (d || '')), ask() {} },
    fetch: async (url, init) => { const body = JSON.parse(init.body); asked.push(body); const [status, j] = await server(body); return new Response(typeof j === 'string' ? j : JSON.stringify(j), { status }); } };
  box.window = box;
  vm.runInNewContext('{' + scriptOf(built), box);
  return { $, asked, steps, local, session, pro: () => $('proBox').hidden === true, stored: () => JSON.parse(local.getItem(LKEY) || 'null'),
    count: a => asked.filter(b => b.action === a).length, fire: (t, e = {}) => (on[t] || []).forEach(f => f(e)),
    // What the browser does when the tab is seen again: all three events at once.
    back() { this.fire('visibilitychange'); this.fire('focus'); this.fire('pageshow'); } };
}
// Lets the page finish its requests. busy: calls into the real license.js, whose hashing takes real time.
let busy = 0;
const settle = async () => { for (let quiet = 0; quiet < 10; quiet++) { await new Promise(r => setImmediate(r)); if (busy) quiet = 0; } };
const opened = async o => { const p = open(o); await settle(); return p; };
const offline = () => { throw new TypeError('Failed to fetch'); };
const answers = map => body => map[body.action] || [502, { ok: false, error: 'failed' }];
const mine = { key: KEY, id: 'lki_1', at: 1 };

for (const bad of ['{}', '[]', 'true', '"text"', '{"key":""}', '{"key":"short"}', '{"key":12345678}', '{"key":"        "}', '{"key":{"length":9},"id":"x"}', '{"id":"lki_1"}']) {
  const p = await opened({ saved: bad, server: offline });
  const cleared = p.stored() === null;
  p.local.setItem(LKEY, bad); p.fire('storage', { key: LKEY, newValue: bad }); p.back(); await settle();
  check(cleared && !p.pro() && p.asked.length === 0, 'page: malformed storage stays locked and is cleared', bad);
}
{ // Locked until the answer is in, then unlocked; coming back to the tab does not ask again.
  let answer; const p = await opened({ saved: mine, server: () => new Promise(r => { answer = r; }) });
  const before = p.pro(); p.back(); await settle();
  const once = p.asked.length === 1;
  answer([200, { ok: true }]); await settle();
  check(!before && once, 'page: locked while the key is being checked, one request in flight');
  check(p.pro(), 'page: confirmed key unlocks');
  p.back(); await settle(); check(p.asked.length === 1 && p.pro(), 'page: a confirmed key is not asked about again');
}
// Trouble reaching the licence service: only a saved activation keeps the unlock.
for (const [name, server] of [['offline', offline], ['unreachable', () => [502, { ok: false, error: 'unreachable' }]], ['failed', () => [502, { ok: false, error: 'failed' }]],
  ['rate_limited', () => [429, { ok: false, error: 'rate_limited' }]], ['error page instead of JSON', () => [503, '<html>']]]) {
  const real = await opened({ saved: mine, server }), forged = await opened({ saved: { key: KEY }, server }), blank = await opened({ saved: { key: KEY, id: ' ' }, server });
  check(real.pro() && real.stored().key === KEY, `page: ${name} keeps a saved activation`);
  check(!forged.pro() && !blank.pro(), `page: ${name} does not unlock a key without an activation`);
}
// Definite answers lock Pro and forget the key.
for (const [name, reply] of [['not valid', [200, { ok: false }]], ['not_found', [404, { ok: false, error: 'not_found' }]], ['inactive', [403, { ok: false, error: 'inactive' }]], ['wrong_product', [403, { ok: false, error: 'wrong_product' }]]]) {
  const p = await opened({ saved: mine, server: () => reply });
  check(!p.pro() && p.stored() === null && /no longer active/.test(p.$('keyMsg').textContent), `page: ${name} locks`);
}
{ // This browser's activation isn't confirmed but the key itself is good.
  const p = await opened({ saved: mine, server: b => b.instance_id ? [404, { ok: false, error: 'not_found' }] : [200, { ok: true }] });
  p.back(); await settle();
  check(p.pro() && p.asked.length === 2 && p.steps.includes('lic:inst-404'), 'page: key-only check keeps Pro');
}
{ // unknown_key: activated again once, quietly, and the new activation is stored.
  const heal = { validate: [403, { ok: false, error: 'unknown_key' }], activate: [200, { ok: true, id: 'lki_2' }] };
  const p = await opened({ saved: mine, server: answers(heal) });
  check(p.pro() && p.count('activate') === 1 && p.stored().id === 'lki_2' && p.stored().key === KEY && p.steps.includes('lic:healed'), 'page: unknown_key heals by activating once');
  for (const error of ['wrong_product', 'inactive', 'not_found']) {
    const q = await opened({ saved: mine, server: answers({ ...heal, activate: [403, { ok: false, error }] }) });
    check(!q.pro() && q.stored() === null, `page: unknown_key then ${error} locks`);
  }
  const limit = { ...heal, activate: [422, { ok: false, error: 'limit' }] };
  const r = await opened({ saved: mine, server: answers(limit) });
  check(r.pro() && r.stored().id === 'lki_1' && r.steps.includes('lic:unknown-kept'), 'page: unknown_key then limit keeps a saved activation');
  const again = await opened({ server: answers(limit), local: r.local, session: r.session });
  check(again.pro() && again.count('activate') === 0, 'page: only one healing try per tab, and a reload keeps Pro');
  const bare = await opened({ saved: { key: KEY }, server: answers(limit) });
  check(!bare.pro(), 'page: unknown_key then limit does not unlock a key without an activation');
}
{ // Checkout finished in another tab: this one unlocks after the service confirms the key, and only then.
  const p = await opened({ server: b => b.license_key === KEY ? [200, { ok: true }] : [404, { ok: false, error: 'not_found' }] });
  const write = v => { const s = JSON.stringify(v); p.local.setItem(LKEY, s); p.fire('storage', { key: LKEY, newValue: s }); };
  write({ key: 'FORGED-KEY-9', id: 'x' }); const instant = p.pro(); await settle();
  check(!instant && !p.pro() && p.stored() === null, 'page: a made-up key written to storage does not unlock');
  write(mine); const early = p.pro(); await settle();
  check(!early && p.pro(), 'page: a key from another tab unlocks once confirmed');
  write(null); check(!p.pro(), 'page: the key removed in another tab locks here too');
}
{ // Back from checkout with a new key while an old, refunded one is still stored: the late answer about the old key must not wipe the new one.
  let old; const p = await opened({ saved: { key: 'OLD-KEY-0001', id: 'lki_0' }, search: `?unlock=1&license_key=${KEY}`,
    server: b => b.license_key === KEY ? [200, { ok: true, id: 'lki_1' }] : new Promise(r => { old = r; }) });
  check(p.pro() && p.stored().key === KEY, 'page: checkout key activates');
  old([403, { ok: false, error: 'inactive' }]); await settle();
  check(p.pro() && p.stored().key === KEY, 'page: a late answer about the old key leaves the new one alone');
}
{ // A browser that refuses to store anything: Pro lasts for the visit, also after switching tabs.
  const local = { getItem: () => null, setItem() { throw new Error('QuotaExceededError'); }, removeItem() {} };
  const p = await opened({ local, search: `?unlock=1&license_key=${KEY}`, server: () => [200, { ok: true, id: 'lki_1' }] });
  p.back(); await settle(); check(p.pro(), 'page: Pro activated without storage survives switching tabs');
}
{ // Page and function together. Dodo calls every key of the account valid; only activation names the product.
  const run = async product => {
    const DB = mockDB(), replies = { validate: [200, { valid: true }], activate: [201, { id: 'lki_new', product: { product_id: product } }], deactivate: [200, {}] };
    const server = async body => { busy++; try { const r = await call(body, replies, { env: { DB } }); return [r.status, r.j]; } finally { busy--; } };
    const p = await opened({ saved: mine, server });
    return { p, DB, next: await opened({ server, local: p.local }) };
  };
  const ok = await run('pdt_TEST');
  check(ok.p.pro() && ok.next.pro() && ok.next.count('activate') === 0, 'end to end: a buyer without a record keeps Pro, and is on record after one visit');
  const no = await run('pdt_OTHER');
  check(!no.p.pro() && no.p.stored() === null && no.DB.tables.lic_key.get(sha(KEY)) === 'pdt_OTHER', 'end to end: a key for another Yan Squared product does not unlock');
}

console.log(fails ? `${fails} FAILED` : 'all license tests passed');
if (fails) process.exit(1);
