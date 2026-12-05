// Tests for the OPDS short link (functions/k/[code].js, 2026-12-01).
// Contract (REVISED 2026-12-01): <first-name><6 digits> (e.g.
// yousef390944) or a legacy "yousNNNN" code, KV op:<code> ->
// { fp, tg_id, created_at }, permanent (never consumed), 20
// attempts/hour/IP, uniform 404 for unknown codes, GET /k/<code>
// -> 302 to /opds/<fp>/ (no-store), /k/<code>/... serves the OPDS
// feed directly as a fallback.
// Standalone Node script — run from the repo root:
//   node functions/k/opds-shortlink.test.mjs
// No network, no production KV/D1, no deploy. Exit 0 = all pass.

import { onRequest, OPDS_CODE_RE, resolveOpdsCode, isOwnerOpdsCode } from "./[code].js";

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) {
    pass++;
    console.log("  PASS " + name);
  } else {
    fail++;
    console.log("  FAIL " + name + (extra ? " — " + extra : ""));
  }
}

const FP = "AbCdEfGhIjKlMnOpQrStUv"; // 22 chars, base64url shape
const CODE = "yous4821";
const TG_ID = 7283934644;

function makeKv(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    async get(key, type) {
      const v = map.get(key);
      if (v === undefined) return null;
      if (type === "json") {
        try { return JSON.parse(v); } catch { return null; }
      }
      return v;
    },
    async put(key, value) { map.set(key, String(value)); },
    async delete(key) { map.delete(key); },
  };
}

function makeDb(rows) {
  return {
    prepare() {
      return {
        bind(...args) {
          return {
            async all() {
              const [limit, offset] = args;
              const sorted = [...rows].sort((a, b) => b.id - a.id);
              return { results: sorted.slice(offset, offset + limit) };
            },
          };
        },
      };
    },
  };
}

const TG_ROWS = [
  { id: 3002, title: "Newest Book", author: "A", ext: "pdf", size: "1 MB", date: "2026-12-01", url: "https://t.me/HiddenChan/1" },
  { id: 3001, title: "Older Book", author: "B", ext: "epub", size: "2 MB", date: "2026-11-30", url: "https://t.me/HiddenChan/2" },
];

function opdsEnv(kv, extra = {}) {
  return { RLIBOOK_KV: kv, TG_D1: makeDb(TG_ROWS), ...extra };
}

async function call(env, path, { ip = "1.2.3.4", method = "GET" } = {}) {
  const req = new Request("https://example.com" + path, {
    method,
    headers: { "cf-connecting-ip": ip },
  });
  const res = await onRequest({ request: req, env, params: {} });
  return {
    status: res.status,
    location: res.headers.get("location"),
    cache: res.headers.get("cache-control"),
    body: await res.text(),
  };
}

function seedKv() {
  return makeKv({
    ["op:" + CODE]: JSON.stringify({ fp: FP, tg_id: TG_ID, created_at: "2026-12-01T00:00:00Z" }),
    ["opf:" + TG_ID]: CODE,
  });
}

// ================= 1. code shape =====================================
console.log("1. Code shape:");
{
  check("1a yous4821 matches", OPDS_CODE_RE.test("yous4821"));
  check("1b yous0000 matches", OPDS_CODE_RE.test("yous0000"));
  check("1c 16-char download code does not match", !OPDS_CODE_RE.test("Ab3dEf9hJk2mNn4p"));
  check("1d YOUS4821 (upper) does not match", !OPDS_CODE_RE.test("YOUS4821"));
  check("1e yous482 (3 digits) does not match", !OPDS_CODE_RE.test("yous482"));
  check("1f yousabcd (letters) does not match", !OPDS_CODE_RE.test("yousabcd"));
  // Revised format (2026-12-01): first name + 6 digits.
  check("1g yousef390944 matches", OPDS_CODE_RE.test("yousef390944"));
  check("1h ali000000 matches", OPDS_CODE_RE.test("ali000000"));
  check("1i yousef39094 (5 digits) does not match", !OPDS_CODE_RE.test("yousef39094"));
  check("1j yousef3909441 (7 digits) does not match", !OPDS_CODE_RE.test("yousef3909441"));
  check("1k Yousef390944 (upper name) does not match", !OPDS_CODE_RE.test("Yousef390944"));
  check("1l yousef39094a (letter tail) does not match", !OPDS_CODE_RE.test("yousef39094a"));
}

// ================= 2. bare code -> 302 ===============================
console.log("2. Bare code 302:");
{
  const kv = seedKv();
  const env = opdsEnv(kv);
  const r = await call(env, "/k/" + CODE, { ip: "10.0.0.1" });
  check("2a 302", r.status === 302, "status=" + r.status);
  check("2b Location is /opds/<fp>/", r.location === "/opds/" + FP + "/", "location=" + r.location);
  check("2c no-store", r.cache === "no-store", "cache=" + r.cache);
  check("2d entry NOT consumed (permanent)", kv.map.has("op:" + CODE));
  check("2e second tap 302s again (permanent, not single-use)",
    (await call(env, "/k/" + CODE, { ip: "10.0.0.1" })).status === 302);
  // Revised format (2026-12-01): a <name><6 digits> code resolves
  // exactly like a legacy one.
  const NEW_CODE = "yousef390944";
  const kv2 = makeKv({
    ["op:" + NEW_CODE]: JSON.stringify({ fp: FP, tg_id: TG_ID, created_at: "2026-12-01T00:00:00Z" }),
    ["opf:" + TG_ID]: NEW_CODE,
  });
  const r2 = await call(opdsEnv(kv2), "/k/" + NEW_CODE, { ip: "10.0.0.10" });
  check("2f new-format code 302s to /opds/<fp>/", r2.status === 302 && r2.location === "/opds/" + FP + "/", "status=" + r2.status + " location=" + r2.location);
  const unknown2 = await call(opdsEnv(kv2), "/k/yousef000000", { ip: "10.0.0.11" });
  check("2g unknown new-format code -> uniform 404", unknown2.status === 404);
}

// ================= 3. fallback: /k/<code>/ serves the root feed ======
console.log("3. Fallback root feed:");
{
  const kv = seedKv();
  const env = opdsEnv(kv);
  const r = await call(env, "/k/" + CODE + "/", { ip: "10.0.0.2" });
  check("3a 200, not a redirect", r.status === 200, "status=" + r.status);
  check("3b no Location header", r.location === null);
  check("3c no-store", r.cache === "no-store");
  check("3d body is the personal root feed",
    r.body.includes("RliBook — My Catalog") && r.body.includes("/opds/" + FP + "/telegram"));
}

// ================= 4. fallback: /k/<code>/telegram ===================
console.log("4. Fallback telegram feed:");
{
  const kv = seedKv();
  const env = opdsEnv(kv);
  const r = await call(env, "/k/" + CODE + "/telegram", { ip: "10.0.0.3" });
  check("4a 200", r.status === 200, "status=" + r.status);
  check("4b newest book first", r.body.indexOf("Newest Book") < r.body.indexOf("Older Book"));
  check("4c no channel name leaks through the fallback", !r.body.includes("HiddenChan") && !r.body.includes("t.me"));
  check("4d no-store", r.cache === "no-store");
  const p2 = await call(env, "/k/" + CODE + "/telegram?page=2", { ip: "10.0.0.3" });
  check("4e ?page=2 passes through (empty page, still 200)", p2.status === 200, "status=" + p2.status);
  const bad = await call(env, "/k/" + CODE + "/nonsense", { ip: "10.0.0.3" });
  check("4f unknown sub-path -> 404", bad.status === 404, "status=" + bad.status);
}

// ================= 5. uniform 404 ====================================
console.log("5. Uniform 404:");
{
  const kv = seedKv();
  const env = opdsEnv(kv);
  const unknown = await call(env, "/k/yous9999", { ip: "10.0.0.4" });
  check("5a unknown code -> 404", unknown.status === 404, "status=" + unknown.status);
  check("5b unknown code page is the OPDS one (no single-use wording)",
    unknown.body.includes("غير موجود أو أُلغي") && !unknown.body.includes("مرة واحدة"));
  // Malformed record: bad fingerprint.
  const kvBadFp = makeKv({ "op:yous1111": JSON.stringify({ fp: "short", tg_id: TG_ID }) });
  const badFp = await call(opdsEnv(kvBadFp), "/k/yous1111", { ip: "10.0.0.5" });
  check("5c malformed fp -> same 404 body as unknown",
    badFp.status === 404 && badFp.body === unknown.body);
  // Malformed record: bad tg_id.
  const kvBadTg = makeKv({ "op:yous2222": JSON.stringify({ fp: FP, tg_id: "nope" }) });
  const badTg = await call(opdsEnv(kvBadTg), "/k/yous2222", { ip: "10.0.0.6" });
  check("5d malformed tg_id -> same 404 body as unknown",
    badTg.status === 404 && badTg.body === unknown.body);
  // Revoked: entry deleted after seeding.
  const kvRevoked = seedKv();
  await kvRevoked.delete("op:" + CODE);
  const revoked = await call(opdsEnv(kvRevoked), "/k/" + CODE, { ip: "10.0.0.7" });
  check("5e revoked code -> same 404 body as unknown",
    revoked.status === 404 && revoked.body === unknown.body);
  // No KV binding at all -> same 404 (nothing to resolve against).
  const noKv = await call({ TG_D1: makeDb(TG_ROWS) }, "/k/" + CODE, { ip: "10.0.0.8" });
  check("5f no KV binding -> same 404 body", noKv.status === 404 && noKv.body === unknown.body);
  // Non-yous 8-char code keeps the OLD download 404 page.
  const other = await call(env, "/k/abcdefgh", { ip: "10.0.0.9" });
  check("5g non-yous code -> old single-use 404 page",
    other.status === 404 && other.body.includes("مرة واحدة"));
  // resolveOpdsCode directly.
  check("5h resolveOpdsCode returns the fp",
    (await resolveOpdsCode({ RLIBOOK_KV: seedKv() }, CODE)) === FP);
  check("5i resolveOpdsCode unknown -> null",
    (await resolveOpdsCode({ RLIBOOK_KV: seedKv() }, "yous9999")) === null);
}

// ================= 6. rate limit: 20/hour/IP =========================
console.log("6. Rate limit:");
{
  const kv = seedKv();
  const env = opdsEnv(kv);
  const ip = "10.0.1.99";
  let ok = 0;
  let over = null;
  for (let i = 0; i < 21; i++) {
    const r = await call(env, "/k/" + CODE, { ip });
    if (r.status === 302) ok++;
    else over = r;
  }
  check("6a first 20 attempts 302", ok === 20, "ok=" + ok);
  check("6b 21st attempt -> 429", over && over.status === 429, "status=" + (over && over.status));
  check("6c 429 is no-store", over && over.cache === "no-store");
  const otherIp = await call(env, "/k/" + CODE, { ip: "10.0.1.100" });
  check("6d a different IP is unaffected", otherIp.status === 302, "status=" + otherIp.status);
  const hourKey = [...kv.map.keys()].find((k) => k.startsWith("opl:10.0.1.99:"));
  check("6e counter key is opl:<ip>:<hour>", !!hourKey, "key=" + hourKey);
  check("6f counter value is 20", kv.map.get(hourKey) === "20", "value=" + kv.map.get(hourKey));
}

// ================= 6b. Owner exemption (2026-12-05) ===================
// The owner's own short code (op:<code> tg_id == RLIBOOK_OWNER_ID)
// bypasses the 20/hour/IP limit as a second chance AFTER the limit
// already refused — everyone else still 429s. The seed code belongs
// to TG_ID 7283934644, so setting RLIBOOK_OWNER_ID to it makes the
// 21st attempt from the same IP 302 again.
console.log("6b. Owner exemption:");
{
  const kv = seedKv();
  const env = opdsEnv(kv, { RLIBOOK_OWNER_ID: String(TG_ID) });
  const ip = "10.0.1.101";
  let ok = 0;
  for (let i = 0; i < 20; i++) {
    const r = await call(env, "/k/" + CODE, { ip });
    if (r.status === 302) ok++;
  }
  check("6b-a owner: first 20 attempts 302", ok === 20, "ok=" + ok);
  const over = await call(env, "/k/" + CODE, { ip });
  check("6b-b owner: 21st attempt still 302 (exempt)", over.status === 302, "status=" + over.status);
  check("6b-c isOwnerOpdsCode: owner code -> true",
    (await isOwnerOpdsCode(env, CODE)) === true);
  check("6b-d isOwnerOpdsCode: unknown code -> false",
    (await isOwnerOpdsCode(env, "yous9999")) === false);
}
{
  // Same code, but the owner id is someone else: still 429.
  const kv = seedKv();
  const env = opdsEnv(kv, { RLIBOOK_OWNER_ID: "999888777" });
  const ip = "10.0.1.102";
  for (let i = 0; i < 20; i++) await call(env, "/k/" + CODE, { ip });
  const over = await call(env, "/k/" + CODE, { ip });
  check("6b-e other owner id: 21st attempt -> 429", over.status === 429, "status=" + over.status);
  check("6b-f isOwnerOpdsCode: other owner -> false",
    (await isOwnerOpdsCode(env, CODE)) === false);
}

// ================= 7. method =========================================
console.log("7. Method:");
{
  const kv = seedKv();
  const r = await call(opdsEnv(kv), "/k/" + CODE, { ip: "10.0.0.10", method: "POST" });
  check("7a POST -> 405", r.status === 405, "status=" + r.status);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
