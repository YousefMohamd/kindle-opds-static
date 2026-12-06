// Test for the Drive status endpoint (functions/api/drive-status.js, §24).
// Standalone Node script — run from the repo root:
//   node functions/api/drive-status.test.mjs
//
// Builds a LOCAL SQLite database (node:sqlite, same engine as D1)
// with a drive_libraries registry + books rows, mocks RLIBOOK_KV
// with a Map, imports the real Function module, and calls onRequest()
// over HTTP semantics. Asserts the one rule that matters: the
// submitter (or the owner) sees the row — INCLUDING a `removed`
// row, which /api/drive-libraries never lists — and everyone else
// gets the same 404 as "no row", so folders cannot be probed.
// No network, no production D1/KV. Exit 0 = all pass.

import { DatabaseSync } from "node:sqlite";
import { onRequest } from "./drive-status.js";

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

const F_REM = "1B6DI3hXN_v1M2HunmRyX_6SnBvmcvqDQ";
const F_PRIV = "PRIVFOLDER1234567890";
const FP_SUB = "AAAAAAAAAAAAAAAAAAAAAA";
const FP_OTHER = "BBBBBBBBBBBBBBBBBBBBBB";
const FP_OWNER = "CCCCCCCCCCCCCCCCCCCCCC";
const OWNER_ID = 7283934644;

const db = new DatabaseSync(":memory:");
db.exec(`
  CREATE TABLE books (
    id INTEGER PRIMARY KEY, title TEXT NOT NULL, author TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'channel',
    ext TEXT NOT NULL DEFAULT '', size TEXT NOT NULL DEFAULT '',
    date TEXT NOT NULL DEFAULT '', url TEXT NOT NULL,
    filename TEXT NOT NULL DEFAULT '', UNIQUE(url, filename));
  CREATE TABLE drive_libraries (
    folder_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '',
    added_by TEXT NOT NULL DEFAULT '', added_at TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    submitter_tg_id INTEGER,
    visibility TEXT NOT NULL DEFAULT 'public',
    requested_at TEXT, reviewed_at TEXT, unavailable_since TEXT);
  INSERT INTO drive_libraries(folder_id, title, added_by, added_at, status, submitter_tg_id, visibility, requested_at) VALUES
    ('${F_REM}', 'كتب | يوسف محمد', '7283934644', '2026-11-27', 'active', 7283934644, 'removed', '2026-11-28T14:58:07Z'),
    ('${F_PRIV}', 'مكتبة خاصة', '111', '2026-12-01', 'active', 111, 'private', NULL);
`);
// 26 books on the removed folder (mirrors the live D1 row).
{
  const ins = db.prepare(
    "INSERT INTO books(id,title,author,source,kind,ext,size,date,url,filename) VALUES (?,?,?,?,?,?,?,?,?,?)",
  );
  for (let i = 1; i <= 26; i++) {
    ins.run(1000 + i, "كتاب " + i, "", "drive:" + F_REM, "drive", "PDF", "", "2026-11-27",
      "https://drive.google.com/file/d/R" + i + "/view", "r" + i + ".pdf");
  }
}

function mockD1(sqlite) {
  return {
    prepare(sql) {
      return {
        bind(...params) {
          return {
            first() {
              const row = sqlite.prepare(sql).get(...params);
              return row === undefined ? null : row;
            },
            all() {
              return { results: sqlite.prepare(sql).all(...params) };
            },
          };
        },
      };
    },
  };
}
function mockKV(entries = {}) {
  const m = new Map(Object.entries(entries));
  return { get: async (k) => (m.has(k) ? m.get(k) : null) };
}
const KV = mockKV({
  ["fp:" + FP_SUB]: JSON.stringify({ tg_id: 7283934644, created_at: "2026-11-27" }),
  ["fp:" + FP_OTHER]: JSON.stringify({ tg_id: 222, created_at: "2026-11-26" }),
  ["fp:" + FP_OWNER]: JSON.stringify({ tg_id: OWNER_ID, created_at: "2026-11-26" }),
});

async function call(env, path, headers = {}) {
  const req = new Request("https://example.com" + path, { method: "GET", headers });
  const res = await onRequest({ request: req, env, params: {} });
  return { status: res.status, body: await res.json() };
}
const env = (extra = {}) => ({ TG_D1: mockD1(db), RLIBOOK_KV: KV, RLIBOOK_OWNER_ID: String(OWNER_ID), ...extra });

// 1. The submitter sees their own REMOVED row, with the real count.
{
  const { status, body } = await call(env(), `/api/drive-status?folder_id=${F_REM}&fp=${FP_SUB}`);
  check("1a status 200", status === 200, `got ${status}`);
  check("1b found:true + removed + 26 books", body.ok === true && body.found === true
    && body.visibility === "removed" && body.count === 26, JSON.stringify(body));
  check("1c title + dates", body.title === "كتب | يوسف محمد"
    && body.added_at === "2026-11-27" && body.requested_at === "2026-11-28T14:58:07Z", JSON.stringify(body));
}
// 2. A stranger gets 404 (same as "no row") — no probing.
{
  const { status, body } = await call(env(), `/api/drive-status?folder_id=${F_REM}&fp=${FP_OTHER}`);
  check("2a stranger -> 404 not_found", status === 404 && body.error === "not_found", `got ${status} ${JSON.stringify(body)}`);
}
// 3. No fingerprint at all -> 401.
{
  const { status, body } = await call(env(), `/api/drive-status?folder_id=${F_REM}`);
  check("3a anonymous -> 401", status === 401 && body.error === "unauthorized", `got ${status}`);
}
// 4. Unknown folder -> found:false (not an error).
{
  const { status, body } = await call(env(), "/api/drive-status?folder_id=NOPEFOLDER123456&fp=" + FP_SUB);
  check("4a unknown folder -> found:false", status === 200 && body.ok === true && body.found === false, JSON.stringify(body));
}
// 5. Bad folder id -> 400.
{
  const { status } = await call(env(), "/api/drive-status?folder_id=short&fp=" + FP_SUB);
  check("5a bad folder_id -> 400", status === 400, `got ${status}`);
}
// 6. The owner sees another submitter's private row.
{
  const { status, body } = await call(env(), `/api/drive-status?folder_id=${F_PRIV}&fp=${FP_OWNER}`);
  check("6a owner sees the private row", status === 200 && body.found === true && body.visibility === "private", JSON.stringify(body));
}
// 7. The rlb_fp cookie works when ?fp= is absent (same fallback as drive-libraries).
{
  const { status, body } = await call(env(), `/api/drive-status?folder_id=${F_REM}`,
    { Cookie: "rlb_fp=" + FP_SUB });
  check("7a cookie fp -> 200 found", status === 200 && body.found === true, `got ${status} ${JSON.stringify(body)}`);
}
// 8. POST -> 405.
{
  const req = new Request("https://example.com/api/drive-status?folder_id=" + F_REM, { method: "POST" });
  const res = await onRequest({ request: req, env: env(), params: {} });
  check("8a POST -> 405", res.status === 405, `got ${res.status}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
