// Tests for the attach-to-collection endpoint
// (functions/api/drive-attach.js), bot v4.8.99 fixB §12b.
// Standalone Node script — run from the repo root:
//   node functions/api/drive-attach.test.mjs
// No network, no production KV/D1, no deploy. Exit 0 = all pass.
//
// The mock D1 answers the registry SELECT by folder id and records
// UPDATEs; it simulates live D1 (NO `collection` column yet — the
// UPDATE throws "no such column") unless built with
// { hasCollectionColumn: true }. The mock KV answers fp: lookups for
// the submitter (111), the owner (999) and a stranger (222), and
// holds the shared `drive_attach` map the endpoint reads/writes.

import { onRequest } from "./drive-attach.js";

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
const PUB = "PUBFOLDER12345678901";
const REMOVED = "REMOVEDFOLDER12345678";
const UNAVAIL = "UNAVAILFOLDER12345678";

function makeKv(attachMap = {}) {
  const store = new Map(Object.entries(attachMap));
  const puts = [];
  return {
    puts,
    getStore: () => Object.fromEntries(store),
    kv: {
      get: async (k) => {
        if (k === "fp:" + SUB_FP) return JSON.stringify({ tg_id: 111 });
        if (k === "fp:" + OWNER_FP) return JSON.stringify({ tg_id: 999 });
        if (k === "fp:" + STRANGER_FP) return JSON.stringify({ tg_id: 222 });
        if (store.has(k)) return store.get(k);
        return null;
      },
      put: async (k, v) => {
        puts.push({ k, v });
        store.set(k, v);
      },
    },
  };
}

function makeD1({ hasCollectionColumn = false, updateChanges = 1, rereadRow = null } = {}) {
  const updates = [];
  const rows = {
    [PRIV]: { folder_id: PRIV, visibility: "private", submitter_tg_id: 111 },
    [PUB]: { folder_id: PUB, visibility: "public", submitter_tg_id: 111 },
    [REMOVED]: { folder_id: REMOVED, visibility: "removed", submitter_tg_id: 111 },
    [UNAVAIL]: { folder_id: UNAVAIL, visibility: "unavailable", submitter_tg_id: 111 },
  };
  return {
    updates,
    db: {
      prepare: (sql) => ({
        bind: (...args) => ({
          first: async () => {
            if (sql.startsWith("SELECT folder_id, visibility")) return rows[args[0]] || null;
            if (sql.startsWith("SELECT folder_id FROM")) {
              return rereadRow || null;
            }
            return null;
          },
          run: async () => {
            if (sql.includes("SET collection") && !hasCollectionColumn) {
              throw new Error("D1_ERROR: no such column: collection");
            }
            updates.push({ sql, args });
            return { meta: { changes: updateChanges } };
          },
          all: async () => ({ results: [] }),
        }),
      }),
    },
  };
}

function env(d1, kvObj, extra = {}) {
  return {
    TG_D1: d1 ? d1.db : null,
    RLIBOOK_KV: kvObj ? kvObj.kv : null,
    TG_SEARCH_BOT_KEY: BOT_KEY,
    RLIBOOK_OWNER_ID: "999",
    ...extra,
  };
}

async function post(envObj, body, headers = {}) {
  const res = await onRequest({
    request: new Request("https://rlibook.tech/api/drive-attach", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    env: envObj,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

// 1. Happy path (live D1, no collection column): owner attaches a
//    private library; KV map is written, D1 UPDATE is swallowed,
//    visibility is NOT changed.
{
  const d1 = makeD1();
  const kvObj = makeKv();
  const r = await post(env(d1, kvObj),
    { folder_id: PRIV, fp: OWNER_FP, collection: "khazendar" },
    { "x-rlibook-bot-key": BOT_KEY });
  check("1 owner attach -> applied, collection echoed",
    r.status === 200 && r.body.ok === true && r.body.applied === true
      && r.body.collection === "khazendar",
    `status=${r.status} body=${JSON.stringify(r.body)}`);
  check("1 visibility unchanged (attach never publishes)",
    r.body.visibility === "private", JSON.stringify(r.body));
  check("1 d1_collection false pre-migration",
    r.body.d1_collection === false, JSON.stringify(r.body));
  check("1 KV drive_attach map written",
    kvObj.puts.length === 1 && kvObj.puts[0].k === "drive_attach"
      && JSON.parse(kvObj.puts[0].v)[PRIV] === "khazendar",
    JSON.stringify(kvObj.puts));
  check("1 no D1 UPDATE recorded (column missing)",
    d1.updates.length === 0, `updates=${d1.updates.length}`);
}

// 2. Post-migration D1 (column exists): the UPDATE lands and
//    d1_collection is true.
{
  const d1 = makeD1({ hasCollectionColumn: true });
  const kvObj = makeKv();
  const r = await post(env(d1, kvObj),
    { folder_id: PRIV, fp: SUB_FP, collection: "sahwa" },
    { "x-rlibook-bot-key": BOT_KEY });
  check("2 submitter attach post-migration -> applied + d1 true",
    r.status === 200 && r.body.applied === true && r.body.d1_collection === true,
    `status=${r.status} body=${JSON.stringify(r.body)}`);
  check("2 exactly one D1 UPDATE, binds collection + folder",
    d1.updates.length === 1 && d1.updates[0].sql.includes("SET collection = ?")
      && d1.updates[0].args[0] === "sahwa" && d1.updates[0].args[1] === PRIV,
    JSON.stringify(d1.updates));
  check("2 KV map also written",
    kvObj.getStore().drive_attach
      && JSON.parse(kvObj.getStore().drive_attach)[PRIV] === "sahwa");
}

// 3. Idempotent re-attach: same collection again -> already:true,
//    KV map re-written with the same value.
{
  const d1 = makeD1();
  const kvObj = makeKv({ drive_attach: JSON.stringify({ [PRIV]: "khazendar" }) });
  const r = await post(env(d1, kvObj),
    { folder_id: PRIV, fp: OWNER_FP, collection: "khazendar" },
    { "x-rlibook-bot-key": BOT_KEY });
  check("3 re-attach same collection -> applied + already:true",
    r.status === 200 && r.body.applied === true && r.body.already === true,
    `status=${r.status} body=${JSON.stringify(r.body)}`);
  check("3 KV map still holds the attach",
    JSON.parse(kvObj.getStore().drive_attach)[PRIV] === "khazendar");
}

// 4. Auth: wrong key / missing key / missing server secret -> fail closed.
{
  const d1 = makeD1();
  const kvObj = makeKv();
  const wrong = await post(env(d1, kvObj),
    { folder_id: PRIV, fp: OWNER_FP, collection: "khazendar" },
    { "x-rlibook-bot-key": "nope" });
  check("4 wrong bot key -> 401", wrong.status === 401, `status=${wrong.status}`);
  const missing = await post(env(d1, kvObj),
    { folder_id: PRIV, fp: OWNER_FP, collection: "khazendar" });
  check("4 missing bot key -> 401", missing.status === 401, `status=${missing.status}`);
  const unconfigured = await post(env(d1, kvObj, { TG_SEARCH_BOT_KEY: "" }),
    { folder_id: PRIV, fp: OWNER_FP, collection: "khazendar" },
    { "x-rlibook-bot-key": BOT_KEY });
  check("4 server secret unset -> 503 (never open)", unconfigured.status === 503,
    `status=${unconfigured.status}`);
  check("4 no KV put on any auth failure", kvObj.puts.length === 0);
}

// 5. Fingerprint + input validation.
{
  const d1 = makeD1();
  const kvObj = makeKv();
  const unknown = await post(env(d1, kvObj),
    { folder_id: PRIV, fp: "zzzzzzzzzzzzzzzzzzzzzz", collection: "khazendar" },
    { "x-rlibook-bot-key": BOT_KEY });
  check("5 unknown fp -> 401", unknown.status === 401, `status=${unknown.status}`);
  const badFolder = await post(env(d1, kvObj),
    { folder_id: "x", fp: OWNER_FP, collection: "khazendar" },
    { "x-rlibook-bot-key": BOT_KEY });
  check("5 bad folder_id -> 400", badFolder.status === 400, `status=${badFolder.status}`);
  const badCollection = await post(env(d1, kvObj),
    { folder_id: PRIV, fp: OWNER_FP, collection: "doab" },
    { "x-rlibook-bot-key": BOT_KEY });
  check("5 bad collection (doab not attachable) -> 400",
    badCollection.status === 400, `status=${badCollection.status}`);
  const personal = await post(env(d1, kvObj),
    { folder_id: PRIV, fp: OWNER_FP, collection: "personal" },
    { "x-rlibook-bot-key": BOT_KEY });
  check("5 collection=personal -> 400 (bot clears client-side, never calls)",
    personal.status === 400, `status=${personal.status}`);
  const missingCollection = await post(env(d1, kvObj),
    { folder_id: PRIV, fp: OWNER_FP },
    { "x-rlibook-bot-key": BOT_KEY });
  check("5 missing collection -> 400",
    missingCollection.status === 400, `status=${missingCollection.status}`);
  check("5 no KV put on validation failure", kvObj.puts.length === 0);
  const get = await onRequest({
    request: new Request("https://rlibook.tech/api/drive-attach", { method: "GET" }),
    env: env(d1, kvObj),
  });
  check("5 GET -> 405", get.status === 405, `status=${get.status}`);
}

// 6. Ownership: a stranger may not attach someone else's library;
//    the owner and the submitter may.
{
  const d1 = makeD1();
  const kvObj = makeKv();
  const stranger = await post(env(d1, kvObj),
    { folder_id: PRIV, fp: STRANGER_FP, collection: "khazendar" },
    { "x-rlibook-bot-key": BOT_KEY });
  check("6 stranger -> 403", stranger.status === 403, `status=${stranger.status}`);
  check("6 stranger triggers no KV put", kvObj.puts.length === 0);
  const submitter = await post(env(d1, kvObj),
    { folder_id: PRIV, fp: SUB_FP, collection: "hindawi" },
    { "x-rlibook-bot-key": BOT_KEY });
  check("6 submitter -> applied",
    submitter.status === 200 && submitter.body.applied === true,
    `status=${submitter.status}`);
}

// 7. States: not indexed -> 404; removed / unavailable -> applied:false.
{
  const d1 = makeD1();
  const kvObj = makeKv();
  const missing = await post(env(d1, kvObj),
    { folder_id: "N0TF0UND123456789012", fp: OWNER_FP, collection: "khazendar" },
    { "x-rlibook-bot-key": BOT_KEY });
  check("7 not indexed -> 404 library not found",
    missing.status === 404 && missing.body.ok === false,
    `status=${missing.status} body=${JSON.stringify(missing.body)}`);
  const removed = await post(env(d1, kvObj),
    { folder_id: REMOVED, fp: OWNER_FP, collection: "khazendar" },
    { "x-rlibook-bot-key": BOT_KEY });
  check("7 removed -> applied:false + unexpected_visibility",
    removed.status === 200 && removed.body.applied === false
      && removed.body.reason === "unexpected_visibility",
    JSON.stringify(removed.body));
  const unavail = await post(env(d1, kvObj),
    { folder_id: UNAVAIL, fp: OWNER_FP, collection: "khazendar" },
    { "x-rlibook-bot-key": BOT_KEY });
  check("7 unavailable -> applied:false + unexpected_visibility",
    unavail.body.applied === false && unavail.body.reason === "unexpected_visibility",
    JSON.stringify(unavail.body));
  check("7 no KV put for any dead/missing state", kvObj.puts.length === 0,
    `puts=${kvObj.puts.length}`);
}

// 8. No D1 binding -> 503, never an open door.
{
  const kvObj = makeKv();
  const r = await post(env(null, kvObj),
    { folder_id: PRIV, fp: OWNER_FP, collection: "khazendar" },
    { "x-rlibook-bot-key": BOT_KEY });
  check("8 no TG_D1 -> 503", r.status === 503, `status=${r.status}`);
  check("8 no KV put without D1", kvObj.puts.length === 0);
}

// 9. Public library attaches too (attach is about the collection,
//    not the visibility): a public row keeps visibility public.
{
  const d1 = makeD1();
  const kvObj = makeKv();
  const r = await post(env(d1, kvObj),
    { folder_id: PUB, fp: OWNER_FP, collection: "electronic" },
    { "x-rlibook-bot-key": BOT_KEY });
  check("9 public library -> applied, visibility stays public",
    r.status === 200 && r.body.applied === true && r.body.visibility === "public",
    `status=${r.status} body=${JSON.stringify(r.body)}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
