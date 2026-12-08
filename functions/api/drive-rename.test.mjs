// Tests for the rename endpoint (functions/api/drive-rename.js),
// item 4 T2. Standalone Node script — run from the repo root:
//   node functions/api/drive-rename.test.mjs
// No network, no production KV/D1, no deploy. Exit 0 = all pass.
//
// Mirrors drive-priv.test.mjs (same auth, same response shape, same
// mock D1/KV): only the target field (title, not visibility) and
// the guard (not removed, not public/pending_public) differ. The
// mock D1 answers the registry SELECT by folder id and records
// UPDATEs; the mock KV answers fp: lookups for the submitter (111),
// the owner (999) and a stranger (222).

import { onRequest } from "./drive-rename.js";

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
const PUB = "PUBFOLDER12345678901";
const PRIV = "PRIVFOLDER1234567890";
const REMOVED = "REMOVEDFOLDER12345678";

const kv = {
  get: async (k) => {
    if (k === "fp:" + SUB_FP) return JSON.stringify({ tg_id: 111 });
    if (k === "fp:" + OWNER_FP) return JSON.stringify({ tg_id: 999 });
    if (k === "fp:" + STRANGER_FP) return JSON.stringify({ tg_id: 222 });
    return null;
  },
};

function makeD1({ updateChanges = 1, reread = null } = {}) {
  const updates = [];
  const rows = {
    [PUB]: { folder_id: PUB, title: "Old Name", visibility: "public", submitter_tg_id: 111 },
    [PRIV]: { folder_id: PRIV, title: "Private Lib", visibility: "private", submitter_tg_id: 111 },
    [REMOVED]: { folder_id: REMOVED, title: "Gone Lib", visibility: "removed", submitter_tg_id: 111 },
  };
  return {
    updates,
    db: {
      prepare: (sql) => ({
        bind: (...args) => ({
          first: async () => {
            if (sql.startsWith("SELECT folder_id, title, visibility")) return rows[args[0]] || null;
            if (sql.startsWith("SELECT title, visibility")) {
              return reread || null;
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
    request: new Request("https://rlibook.tech/api/drive-rename", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    env: envObj,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

// 1. Happy path: submitter renames a public library -> applied, one guarded UPDATE.
{
  const d1 = makeD1();
  const r = await post(env(d1), { folder_id: PUB, fp: SUB_FP, title: "New Name" }, { "x-rlibook-bot-key": BOT_KEY });
  check("1 submitter rename -> applied + title",
    r.status === 200 && r.body.ok === true && r.body.applied === true && r.body.title === "New Name",
    `status=${r.status} body=${JSON.stringify(r.body)}`);
  check("1 exactly one UPDATE, guarded against removed",
    d1.updates.length === 1 && d1.updates[0].sql.includes("visibility != 'removed'"));
  check("1 UPDATE sets the new title",
    d1.updates[0].args[0] === "New Name" && d1.updates[0].args[1] === PUB,
    JSON.stringify(d1.updates[0]));
}
// 2. Owner renames a library submitted by someone else -> applied.
{
  const d1 = makeD1();
  const r = await post(env(d1), { folder_id: PUB, fp: OWNER_FP, title: "Owner Name" }, { "x-rlibook-bot-key": BOT_KEY });
  check("2 owner rename -> applied", r.status === 200 && r.body.applied === true, JSON.stringify(r.body));
}
// 3. Stranger -> 403, no UPDATE.
{
  const d1 = makeD1();
  const r = await post(env(d1), { folder_id: PUB, fp: STRANGER_FP, title: "Nope" }, { "x-rlibook-bot-key": BOT_KEY });
  check("3 stranger -> 403", r.status === 403 && r.body.ok === false, JSON.stringify(r.body));
  check("3 stranger -> no UPDATE", d1.updates.length === 0);
}
// 4. Bad titles -> 400, no UPDATE (empty, over-long, line break).
{
  const d1 = makeD1();
  for (const [label, title] of [["empty", ""], ["spaces", "   "], ["over-long", "x".repeat(101)], ["newline", "a\nb"]]) {
    const r = await post(env(d1), { folder_id: PUB, fp: SUB_FP, title }, { "x-rlibook-bot-key": BOT_KEY });
    check(`4 bad title (${label}) -> 400`, r.status === 400 && r.body.error === "bad title", JSON.stringify(r.body));
  }
  check("4 bad titles -> no UPDATE", d1.updates.length === 0);
}
// 5. Same title -> already:true, no UPDATE.
{
  const d1 = makeD1();
  const r = await post(env(d1), { folder_id: PUB, fp: SUB_FP, title: "Old Name" }, { "x-rlibook-bot-key": BOT_KEY });
  check("5 same title -> already:true", r.status === 200 && r.body.applied === true && r.body.already === true, JSON.stringify(r.body));
  check("5 same title -> no UPDATE", d1.updates.length === 0);
}
// 6. Removed row -> applied:false unexpected_visibility, no UPDATE.
{
  const d1 = makeD1();
  const r = await post(env(d1), { folder_id: REMOVED, fp: SUB_FP, title: "New" }, { "x-rlibook-bot-key": BOT_KEY });
  check("6 removed -> unexpected_visibility", r.status === 200 && r.body.applied === false && r.body.reason === "unexpected_visibility", JSON.stringify(r.body));
  check("6 removed -> no UPDATE", d1.updates.length === 0);
}
// 7. Not indexed -> applied:false not_indexed.
{
  const d1 = makeD1();
  const r = await post(env(d1), { folder_id: "NOFOLDER123456789012", fp: SUB_FP, title: "New" }, { "x-rlibook-bot-key": BOT_KEY });
  check("7 unknown folder -> not_indexed", r.status === 200 && r.body.applied === false && r.body.reason === "not_indexed", JSON.stringify(r.body));
}
// 8. Auth + method + env guards.
{
  const d1 = makeD1();
  const noKey = await post(env(d1), { folder_id: PUB, fp: SUB_FP, title: "New" });
  check("8a missing bot key -> 401", noKey.status === 401, JSON.stringify(noKey.body));
  const wrongKey = await post(env(d1), { folder_id: PUB, fp: SUB_FP, title: "New" }, { "x-rlibook-bot-key": "wrong" });
  check("8b wrong bot key -> 401", wrongKey.status === 401);
  const noFp = await post(env(d1), { folder_id: PUB, fp: "ZZZZZZZZZZZZZZZZZZZZZZ", title: "New" }, { "x-rlibook-bot-key": BOT_KEY });
  check("8c unknown fingerprint -> 401", noFp.status === 401);
  const badFolder = await post(env(d1), { folder_id: "bad!", fp: SUB_FP, title: "New" }, { "x-rlibook-bot-key": BOT_KEY });
  check("8d bad folder_id -> 400", badFolder.status === 400 && badFolder.body.error === "bad folder_id");
  const noD1 = await post(env(null), { folder_id: PUB, fp: SUB_FP, title: "New" }, { "x-rlibook-bot-key": BOT_KEY });
  check("8e no D1 -> 503", noD1.status === 503);
  const noBotKeyEnv = await post(env(d1, { TG_SEARCH_BOT_KEY: "" }), { folder_id: PUB, fp: SUB_FP, title: "New" }, { "x-rlibook-bot-key": BOT_KEY });
  check("8f bot key not configured server-side -> 503", noBotKeyEnv.status === 503);
  const getReq = await onRequest({
    request: new Request("https://rlibook.tech/api/drive-rename", { method: "GET" }),
    env: env(d1),
  });
  check("8g GET -> 405", getReq.status === 405, `status=${getReq.status}`);
}
// 9. Lost race: UPDATE changes 0 -> re-read decides (same title -> already, different -> 409).
{
  const d1a = makeD1({ updateChanges: 0, reread: { title: "New Name", visibility: "public" } });
  const ra = await post(env(d1a), { folder_id: PUB, fp: SUB_FP, title: "New Name" }, { "x-rlibook-bot-key": BOT_KEY });
  check("9a race, title already new -> already:true", ra.status === 200 && ra.body.already === true, JSON.stringify(ra.body));
  const d1b = makeD1({ updateChanges: 0, reread: { title: "Old Name", visibility: "removed" } });
  const rb = await post(env(d1b), { folder_id: PUB, fp: SUB_FP, title: "New Name" }, { "x-rlibook-bot-key": BOT_KEY });
  check("9b race, row removed meanwhile -> 409", rb.status === 409, JSON.stringify(rb.body));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
