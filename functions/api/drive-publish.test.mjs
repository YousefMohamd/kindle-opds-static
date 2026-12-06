// Tests for the direct-publish endpoint
// (functions/api/drive-publish.js), bot v4.8.99 fixB §12i.
// Standalone Node script — run from the repo root:
//   node functions/api/drive-publish.test.mjs
// No network, no production KV/D1, no deploy. Exit 0 = all pass.
//
// The mock D1 answers the registry SELECT by folder id and records
// UPDATEs; the mock KV answers fp: lookups for the submitter (111),
// the owner (999) and a stranger (222). Publishing is OWNER ONLY:
// the submitter gets a 403 even for their own library.

import { onRequest } from "./drive-publish.js";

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

const BOT_KEY = "test-bot-key";
const SUB_FP = "SubFpSubFpSubFpSubFp12";
const OWNER_FP = "OwnFpOwnFpOwnFpOwnFp12";
const STRANGER_FP = "StrFpStrFpStrFpStrFp12";
const PRIV = "PRIVFOLDER1234567890";
const PEND = "PENDFOLDER12345678901";
const PUB = "PUBFOLDER12345678901";
const REMOVED = "REMOVEDFOLDER12345678";

const kv = {
  get: async (k) => {
    if (k === "fp:" + SUB_FP) return JSON.stringify({ tg_id: 111 });
    if (k === "fp:" + OWNER_FP) return JSON.stringify({ tg_id: 999 });
    if (k === "fp:" + STRANGER_FP) return JSON.stringify({ tg_id: 222 });
    return null;
  },
};

function makeD1({ updateChanges = 1, rereadVisibility = null } = {}) {
  const updates = [];
  const rows = {
    [PRIV]: { folder_id: PRIV, visibility: "private", submitter_tg_id: 111 },
    [PEND]: { folder_id: PEND, visibility: "pending_public", submitter_tg_id: 111 },
    [PUB]: { folder_id: PUB, visibility: "public", submitter_tg_id: 111 },
    [REMOVED]: { folder_id: REMOVED, visibility: "removed", submitter_tg_id: 111 },
  };
  return {
    updates,
    db: {
      prepare: (sql) => ({
        bind: (...args) => ({
          first: async () => {
            if (sql.startsWith("SELECT folder_id, visibility")) return rows[args[0]] || null;
            if (sql.startsWith("SELECT visibility")) {
              return rereadVisibility ? { visibility: rereadVisibility } : null;
            }
            return null;
          },
          run: async () => {
            updates.push({ sql, args });
            return { meta: { changes: updateChanges } };
          },
          all: async () => ({ results: [] }),
        }),
      }),
    },
  };
}

function env(d1, extra = {}) {
  return {
    TG_D1: d1 ? d1.db : null,
    RLIBOOK_KV: kv,
    TG_SEARCH_BOT_KEY: BOT_KEY,
    RLIBOOK_OWNER_ID: "999",
    ...extra,
  };
}

async function post(envObj, body, headers = {}) {
  const res = await onRequest({
    request: new Request("https://rlibook.tech/api/drive-publish", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    env: envObj,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

// 1. Happy path: owner publishes a private library -> public, one
//    guarded UPDATE.
{
  const d1 = makeD1();
  const r = await post(env(d1), { folder_id: PRIV, fp: OWNER_FP }, { "x-rlibook-bot-key": BOT_KEY });
  check("1 private -> applied", r.status === 200 && r.body.ok === true && r.body.applied === true,
    `status=${r.status} body=${JSON.stringify(r.body)}`);
  check("1 exactly one UPDATE, sets public, guarded to private/pending",
    d1.updates.length === 1 && d1.updates[0].sql.includes("visibility = 'public'")
      && d1.updates[0].sql.includes("visibility IN ('private', 'pending_public')"),
    JSON.stringify(d1.updates));
  check("1 UPDATE binds the folder", d1.updates[0].args.includes(PRIV));
}

// 2. Owner publishes a pending_public library too (same UPDATE).
{
  const d1 = makeD1();
  const r = await post(env(d1), { folder_id: PEND, fp: OWNER_FP }, { "x-rlibook-bot-key": BOT_KEY });
  check("2 pending_public -> applied",
    r.status === 200 && r.body.applied === true, `status=${r.status}`);
  check("2 one UPDATE", d1.updates.length === 1, `updates=${d1.updates.length}`);
}

// 3. Auth: wrong key / missing key / missing server secret -> fail closed.
{
  const d1 = makeD1();
  const wrong = await post(env(d1), { folder_id: PRIV, fp: OWNER_FP }, { "x-rlibook-bot-key": "nope" });
  check("3 wrong bot key -> 401", wrong.status === 401, `status=${wrong.status}`);
  const missing = await post(env(d1), { folder_id: PRIV, fp: OWNER_FP });
  check("3 missing bot key -> 401", missing.status === 401, `status=${missing.status}`);
  const unconfigured = await post(env(d1, { TG_SEARCH_BOT_KEY: "" }), { folder_id: PRIV, fp: OWNER_FP },
    { "x-rlibook-bot-key": BOT_KEY });
  check("3 server secret unset -> 503 (never open)", unconfigured.status === 503, `status=${unconfigured.status}`);
  check("3 no UPDATE on any auth failure", d1.updates.length === 0);
}

// 4. Fingerprint + input validation.
{
  const d1 = makeD1();
  const unknown = await post(env(d1), { folder_id: PRIV, fp: "zzzzzzzzzzzzzzzzzzzzzz" },
    { "x-rlibook-bot-key": BOT_KEY });
  check("4 unknown fp -> 401", unknown.status === 401, `status=${unknown.status}`);
  const badFolder = await post(env(d1), { folder_id: "x", fp: OWNER_FP }, { "x-rlibook-bot-key": BOT_KEY });
  check("4 bad folder_id -> 400", badFolder.status === 400, `status=${badFolder.status}`);
  check("4 no UPDATE on validation failure", d1.updates.length === 0);
  const get = await onRequest({
    request: new Request("https://rlibook.tech/api/drive-publish", { method: "GET" }),
    env: env(d1),
  });
  check("4 GET -> 405", get.status === 405, `status=${get.status}`);
}

// 5. Owner ONLY: the submitter may NOT publish their own library
//    directly, and neither may a stranger. Unconfigured owner id
//    fails closed with 503.
{
  const d1 = makeD1();
  const submitter = await post(env(d1), { folder_id: PRIV, fp: SUB_FP },
    { "x-rlibook-bot-key": BOT_KEY });
  check("5 submitter -> 403 owner only", submitter.status === 403, `status=${submitter.status}`);
  const stranger = await post(env(d1), { folder_id: PRIV, fp: STRANGER_FP },
    { "x-rlibook-bot-key": BOT_KEY });
  check("5 stranger -> 403", stranger.status === 403, `status=${stranger.status}`);
  check("5 no UPDATE for non-owners", d1.updates.length === 0);
  const noOwner = await post(env(d1, { RLIBOOK_OWNER_ID: "" }), { folder_id: PRIV, fp: OWNER_FP },
    { "x-rlibook-bot-key": BOT_KEY });
  check("5 owner id unconfigured -> 503 (never open)", noOwner.status === 503,
    `status=${noOwner.status}`);
}

// 6. States: not indexed -> 404; already public -> applied+already;
//    removed -> applied:false.
{
  const d1 = makeD1();
  const missing = await post(env(d1), { folder_id: "N0TF0UND123456789012", fp: OWNER_FP },
    { "x-rlibook-bot-key": BOT_KEY });
  check("6 not indexed -> 404 library not found",
    missing.status === 404 && missing.body.ok === false,
    `status=${missing.status} body=${JSON.stringify(missing.body)}`);
  const pub = await post(env(d1), { folder_id: PUB, fp: OWNER_FP }, { "x-rlibook-bot-key": BOT_KEY });
  check("6 already public -> applied:true + already:true (idempotent)",
    pub.status === 200 && pub.body.applied === true && pub.body.already === true,
    JSON.stringify(pub.body));
  const removed = await post(env(d1), { folder_id: REMOVED, fp: OWNER_FP },
    { "x-rlibook-bot-key": BOT_KEY });
  check("6 removed -> applied:false + unexpected_visibility",
    removed.body.applied === false && removed.body.reason === "unexpected_visibility",
    JSON.stringify(removed.body));
  check("6 no UPDATE for any non-publishable state", d1.updates.length === 0,
    `updates=${d1.updates.length}`);
}

// 7. No D1 binding -> 503, never an open door.
{
  const r = await post(env(null), { folder_id: PRIV, fp: OWNER_FP }, { "x-rlibook-bot-key": BOT_KEY });
  check("7 no TG_D1 -> 503", r.status === 503, `status=${r.status}`);
}

// 8. Lost UPDATE race: 0 rows changed + re-read says public ->
//    already_public-equivalent (applied:true + already:true).
{
  const d1 = makeD1({ updateChanges: 0, rereadVisibility: "public" });
  const r = await post(env(d1), { folder_id: PRIV, fp: OWNER_FP }, { "x-rlibook-bot-key": BOT_KEY });
  check("8 raced approve -> applied:true + already:true",
    r.status === 200 && r.body.applied === true && r.body.already === true,
    `status=${r.status} body=${JSON.stringify(r.body)}`);
}

// 9. Lost UPDATE race, re-read still private -> 409 concurrent update.
{
  const d1 = makeD1({ updateChanges: 0, rereadVisibility: "private" });
  const r = await post(env(d1), { folder_id: PRIV, fp: OWNER_FP }, { "x-rlibook-bot-key": BOT_KEY });
  check("9 raced + still private -> 409", r.status === 409, `status=${r.status}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
