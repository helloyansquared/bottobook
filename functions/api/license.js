// Cloudflare Pages Function: POST /api/license
// Activates or validates a BotToBook Pro licence key with Dodo Payments' public licence endpoints
// (no API key involved). Only keys issued for our product are accepted, and the customer's
// details in Dodo's answer are not passed on to the browser.
const PRODUCT_ID = "pdt_0NsiGNGJQuwqIj9MbEkoP";
const DODO = "https://live.dodopayments.com/licenses/";
const MAX_BODY = 2000, DODO_TIMEOUT_MS = 8000;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

// Spam guard, in memory only (per isolate): this endpoint is a public proxy to Dodo, so without it a script
// could probe keys or use up the activation slots of a key it has seen.
const WINDOW_MS = 10_000, MAX_PER_WINDOW = 20;
const recent = new Map();
function tooMany(ip, now) {
  const e = recent.get(ip);
  if (!e || now - e.t > WINDOW_MS) { if (recent.size > 5000) recent.clear(); recent.set(ip, { t: now, n: 1 }); return false; }
  e.n += 1;
  return e.n > MAX_PER_WINDOW;
}

// Only the site's own pages may call this. Browsers always send Origin on a POST fetch and Sec-Fetch-Site
// when they support it; a request with neither (curl, a server) can't be told apart and is let through.
function crossSite(request) {
  const sfs = request.headers.get("sec-fetch-site");
  if (sfs && sfs !== "same-origin" && sfs !== "none") return true;
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) return true;
  return false;
}

async function sha256hex(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d), b => b.toString(16).padStart(2, "0")).join("");
}

// Dodo's public validate endpoint says only {valid: boolean}, so it cannot say which product an instance or
// key belongs to. Activation does return the product: we record it in the shared D1 database (site_hits),
// so a key for another Dodo product cannot be used here later.
//   lic_inst (inst, product): activation instance id -> product
//   lic_key  (k, product):    SHA-256 hex of the licence key -> product (the key itself is never stored)
// Validation only passes what is recorded for BotToBook. Without a working database the product can't be checked and
// the answer is "failed" (the page keeps a saved unlock). A valid key with no record (activated before these tables)
// is "unknown_key": refused here, and the page activates it again once, which records it or proves it is foreign.
const ready = new WeakSet(); // databases whose tables were already created in this isolate
async function db(env) {
  if (!env || !env.DB) return null;
  if (!ready.has(env.DB)) {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS lic_inst (inst TEXT PRIMARY KEY, product TEXT NOT NULL)").run();
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS lic_key (k TEXT PRIMARY KEY, product TEXT NOT NULL)").run();
    ready.add(env.DB);
  }
  return env.DB;
}
async function remember(env, table, value, product) {
  if (!value || !product) return;
  try {
    const d = await db(env); if (!d) return;
    const sql = table === "lic_inst" ? "INSERT OR REPLACE INTO lic_inst (inst, product) VALUES (?1, ?2)"
                                     : "INSERT OR REPLACE INTO lic_key (k, product) VALUES (?1, ?2)";
    await d.prepare(sql).bind(value, product).run();
  } catch (e) { console.log("lic db error", String(e)); }
}
// {product: "" when there is no record, error: true when the database could not be asked}.
async function productOf(env, table, value) {
  if (!value) return { product: "", error: false };
  try {
    const d = await db(env); if (!d) return { product: "", error: false };
    const sql = table === "lic_inst" ? "SELECT product FROM lic_inst WHERE inst = ?1"
                                     : "SELECT product FROM lic_key WHERE k = ?1";
    const row = await d.prepare(sql).bind(value).first();
    return { product: row && row.product ? String(row.product) : "", error: false };
  } catch (e) { console.log("lic db error", String(e)); return { product: "", error: true }; }
}

const dodo = (action, body) => fetch(DODO + action, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(DODO_TIMEOUT_MS),
});

export async function onRequestPost({ request, env }) {
  if (!PRODUCT_ID || !PRODUCT_ID.startsWith("pdt_")) return json({ ok: false, error: "unconfigured" }, 503);
  if (crossSite(request)) return json({ ok: false, error: "forbidden" }, 403);
  const ip = request.headers.get("cf-connecting-ip") || "";
  if (ip && tooMany(ip, Date.now())) return json({ ok: false, error: "rate_limited" }, 429);

  if (+(request.headers.get("content-length") || 0) > MAX_BODY) return json({ ok: false, error: "too_large" }, 413);
  let input;
  try {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).length > MAX_BODY) return json({ ok: false, error: "too_large" }, 413);
    input = JSON.parse(raw);
  } catch { return json({ ok: false, error: "bad_request" }, 400); }
  if (!input || typeof input !== "object") return json({ ok: false, error: "bad_request" }, 400);
  const action = input.action;
  const key = typeof input.license_key === "string" ? input.license_key.trim() : "";
  const instance = typeof input.instance_id === "string" ? input.instance_id.trim() : "";
  if (!["activate", "validate"].includes(action) || !key || key.length > 200 || instance.length > 200) return json({ ok: false, error: "bad_request" }, 400);

  const k = await sha256hex(key);

  if (action === "activate") {
    // A key already seen for another product is refused before it uses up an activation slot at Dodo.
    // A database error doesn't stop an activation: Dodo's answer names the product.
    const known = await productOf(env, "lic_key", k);
    if (known.product && known.product !== PRODUCT_ID) return json({ ok: false, error: "wrong_product" }, 403);
    let r, data = {};
    try {
      r = await dodo("activate", { license_key: key, name: String(input.name || "browser").slice(0, 60) });
      data = await r.json().catch(() => ({}));
    } catch { return json({ ok: false, error: "unreachable" }, 502); }
    if (r.status === 404) return json({ ok: false, error: "not_found" }, 404);
    if (r.status === 403) return json({ ok: false, error: "inactive" }, 403);
    if (r.status === 422) return json({ ok: false, error: "limit" }, 422);
    if (!r.ok) return json({ ok: false, error: "failed" }, 502);
    const product = data.product && data.product.product_id;
    if (product !== PRODUCT_ID) {
      // Give the slot back to the owner of that key (best effort), and remember the key's product.
      if (data.id) { try { await dodo("deactivate", { license_key: key, license_key_instance_id: data.id }); } catch (e) { console.log("lic deactivate error", String(e)); } }
      if (typeof product === "string" && product) await remember(env, "lic_key", k, product);
      return json({ ok: false, error: "wrong_product" }, 403);
    }
    await remember(env, "lic_inst", data.id, PRODUCT_ID);
    await remember(env, "lic_key", k, PRODUCT_ID);
    return json({ ok: true, id: data.id });
  }

  // validate
  let r, data = {};
  try {
    r = await dodo("validate", { license_key: key, ...(instance ? { license_key_instance_id: instance } : {}) });
    data = await r.json().catch(() => ({}));
  } catch { return json({ ok: false, error: "unreachable" }, 502); }
  if (r.status === 404) return json({ ok: false, error: "not_found" }, 404);
  if (!r.ok) return json({ ok: false, error: "failed" }, 502);
  if (data.valid !== true) return json({ ok: false });
  // Dodo's "valid" covers every product of the account: only a record for this product passes.
  if (!env || !env.DB) return json({ ok: false, error: "failed" }, 502);
  const inst = await productOf(env, "lic_inst", instance);
  const kb = await productOf(env, "lic_key", k);
  if (inst.error || kb.error) return json({ ok: false, error: "failed" }, 502);
  const product = inst.product || kb.product;
  if (!product) return json({ ok: false, error: "unknown_key" }, 403);
  return product === PRODUCT_ID ? json({ ok: true }) : json({ ok: false, error: "wrong_product" }, 403);
}

export async function onRequest() {
  return json({ ok: false, error: "method_not_allowed" }, 405);
}
