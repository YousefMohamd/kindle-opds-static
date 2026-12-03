// Test for the catalog-language endpoint (functions/api/catalog-language.js).
// Standalone Node script — run from the repo root:
//   node functions/api/catalog-language.test.mjs
//
// The site asks the catalog language at first visit (the setup
// question from the 2026-11-29 final test, item 3); this endpoint
// stores the choice under KV `catalog-lang:<tg_id>` ("ar" | "en"),
// the same key the bot's catalog sender reads. Mocks RLIBOOK_KV
// with a Map, imports the real Function module, and calls
// onRequest(). Asserts: anonymous GET -> linked:false, lang:null;
// linked GET with no choice -> lang:null; POST stores ar/en and
// GET returns them; invalid lang -> 400; anonymous POST -> 401;
// a fingerprint only writes its OWN key; no KV -> 503.
// No network, no production KV. Exit 0 = all pass.

import { onRequest } from "./catalog-language.js";

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) {
    pass++;
    console.log(`  PASS ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${extra ? " — " + extra : ""}`);
  }
}

const FP = "testfingerprint123456";
const OTHER_FP = "otherfingerprint78901";

function mockKV(entries = {}) {
  const m = new Map(Object.entries(entries));
  return {
    _map: m,
    get: async (k, type) => {
      const v = m.has(k) ? m.get(k) : null;
      if (v === null) return null;
      if (type === "json") {
        try { return JSON.parse(v); } catch { return null; }
      }
      return v;
    },
    put: async (k, v) => { m.set(k, String(v)); },
    delete: async (k) => { m.delete(k); },
  };
}

const envWith = (kv) => ({ RLIBOOK_KV: kv });
const linkedKv = () => mockKV({
  ["fp:" + FP]: JSON.stringify({ tg_id: 111 }),
  ["fp:" + OTHER_FP]: JSON.stringify({ tg_id: 222 }),
});

async function call(env, path, method = "GET", body = null, headers = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== null) {
    init.body = JSON.stringify(body);
    init.headers["content-type"] = "application/json";
  }
  const req = new Request("https://example.com" + path, init);
  const res = await onRequest({ request: req, env, params: {} });
  let data = null;
  try { data = JSON.parse(await res.text()); } catch { data = null; }
  return { status: res.status, data };
}

// 1. Anonymous GET -> linked:false, lang:null.
{
  const kv = linkedKv();
  const r = await call(envWith(kv), "/api/catalog-language");
  check("1a anonymous GET -> 200 linked:false lang:null",
    r.status === 200 && r.data && r.data.linked === false && r.data.lang === null,
    `status=${r.status} body=${JSON.stringify(r.data)}`);
}

// 2. Linked GET with no choice stored -> lang:null; POST stores it.
{
  const kv = linkedKv();
  const e = envWith(kv);
  const r = await call(e, "/api/catalog-language?fp=" + FP);
  check("2a linked GET, no choice -> lang:null",
    r.status === 200 && r.data && r.data.linked === true && r.data.lang === null,
    `status=${r.status} body=${JSON.stringify(r.data)}`);
  const p = await call(e, "/api/catalog-language?fp=" + FP, "POST", { lang: "en" });
  check("2b POST en -> 200 ok",
    p.status === 200 && p.data && p.data.ok === true && p.data.lang === "en",
    `status=${p.status} body=${JSON.stringify(p.data)}`);
  check("2c stored under catalog-lang:<tg_id>",
    kv._map.get("catalog-lang:111") === "en");
  const r2 = await call(e, "/api/catalog-language?fp=" + FP);
  check("2d GET after POST -> lang:en",
    r2.status === 200 && r2.data && r2.data.lang === "en",
    `body=${JSON.stringify(r2.data)}`);
  const p2 = await call(e, "/api/catalog-language?fp=" + FP, "POST", { lang: "ar" });
  check("2e POST ar overwrites -> lang:ar",
    p2.status === 200 && p2.data.lang === "ar" && kv._map.get("catalog-lang:111") === "ar");
}

// 3. Cookie identity works (no ?fp= needed).
{
  const kv = linkedKv();
  kv._map.set("catalog-lang:111", "en");
  const r = await call(envWith(kv), "/api/catalog-language", "GET", null,
    { Cookie: "rlb_fp=" + FP });
  check("3a GET with rlb_fp cookie -> linked + stored lang",
    r.status === 200 && r.data && r.data.linked === true && r.data.lang === "en",
    `status=${r.status} body=${JSON.stringify(r.data)}`);
}

// 4. Validation + auth.
{
  const kv = linkedKv();
  const e = envWith(kv);
  const bad = await call(e, "/api/catalog-language?fp=" + FP, "POST", { lang: "fr" });
  check("4a POST invalid lang -> 400",
    bad.status === 400 && bad.data && bad.data.error === "E_BAD_LANG",
    `status=${bad.status} body=${JSON.stringify(bad.data)}`);
  const empty = await call(e, "/api/catalog-language?fp=" + FP, "POST", {});
  check("4b POST missing lang -> 400", empty.status === 400, `status=${empty.status}`);
  const anon = await call(e, "/api/catalog-language", "POST", { lang: "ar" });
  check("4c anonymous POST -> 401 E_NOT_LINKED",
    anon.status === 401 && anon.data && anon.data.error === "E_NOT_LINKED",
    `status=${anon.status} body=${JSON.stringify(anon.data)}`);
  check("4d failed POSTs stored nothing",
    !kv._map.has("catalog-lang:111"));
  const unknown = await call(e, "/api/catalog-language?fp=revoked-or-unknown", "POST", { lang: "ar" });
  check("4e unknown fingerprint POST -> 401",
    unknown.status === 401, `status=${unknown.status}`);
}

// 5. One fingerprint only writes its OWN key.
{
  const kv = linkedKv();
  const e = envWith(kv);
  await call(e, "/api/catalog-language?fp=" + OTHER_FP, "POST", { lang: "en" });
  check("5a other user writes catalog-lang:222 only",
    kv._map.get("catalog-lang:222") === "en" && !kv._map.has("catalog-lang:111"));
}

// 6. No KV -> 503.
{
  const r = await call({}, "/api/catalog-language");
  check("6a no KV GET -> 503", r.status === 503, `status=${r.status}`);
  const p = await call({}, "/api/catalog-language", "POST", { lang: "ar" });
  check("6b no KV POST -> 503", p.status === 503, `status=${p.status}`);
}

// 7. Other methods -> 405.
{
  const kv = linkedKv();
  const r = await call(envWith(kv), "/api/catalog-language?fp=" + FP, "DELETE");
  check("7a DELETE -> 405", r.status === 405, `status=${r.status}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
