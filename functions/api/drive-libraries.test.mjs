// Test for the Drive library list (functions/api/drive-libraries.js).
// Standalone Node script — run from the repo root:
//   node functions/api/drive-libraries.test.mjs
//
// Builds a LOCAL SQLite database (node:sqlite, same engine as D1)
// with a drive_libraries registry + books rows, mocks RLIBOOK_KV
// with a Map, imports the real Function module, and calls onRequest()
// over HTTP semantics. Asserts the two-type visibility rule:
// public for everyone, private/pending only for the submitter
// (pending also for the owner). No network, no production D1/KV.
// Exit 0 = all pass.

import { DatabaseSync } from "node:sqlite";
import { onRequest } from "./drive-libraries.js";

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

const F_PUB = "1EFegWouzH4CXHzX2N-NfD18mJbtDLQAP";
const F_PRIV = "PRIVFOLDER1234567890";
const F_PEND = "PENDFOLDER1234567890";
const F_REM = "REMFOLDER1234567890";
const F_UNAV = "UNAVFOLDER123456789";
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
    requested_at TEXT, reviewed_at TEXT, unavailable_since TEXT,
    collection TEXT);
  INSERT INTO drive_libraries(folder_id, title, submitter_tg_id, visibility, unavailable_since, collection) VALUES
    ('${F_PUB}', 'Oriental Music', NULL, 'public', NULL, 'project'),
    ('${F_PRIV}', 'مكتبة خاصة', 111, 'private', NULL, NULL),
    ('${F_PEND}', 'مكتبة بانتظار', 111, 'pending_public', NULL, NULL),
    ('${F_REM}', 'مكتبة محذوفة', 111, 'removed', NULL, NULL),
    ('${F_UNAV}', 'مكتبة غير متاحة', 111, 'unavailable', '2026-11-30T04:05:00Z', NULL);
  INSERT INTO books(id,title,author,source,kind,ext,size,date,url,filename) VALUES
    (1, 'نزهة الزمان', '', 'drive:${F_PUB}', 'drive', 'PDF', '', '2025-07-03', 'https://drive.google.com/file/d/F1/view', 'a.pdf'),
    (2, 'كتاب خاص', '', 'drive:${F_PRIV}', 'drive', 'EPUB', '', '2025-07-03', 'https://drive.google.com/file/d/F2/view', 'b.epub'),
    (3, 'كتاب بانتظار', '', 'drive:${F_PEND}', 'drive', 'PDF', '', '2025-07-03', 'https://drive.google.com/file/d/F3/view', 'c.pdf'),
    (4, 'كتاب محذوف', '', 'drive:${F_REM}', 'drive', 'PDF', '', '2025-07-03', 'https://drive.google.com/file/d/F4/view', 'd.pdf'),
    (5, 'كتاب غير متاح', '', 'drive:${F_UNAV}', 'drive', 'PDF', '', '2025-07-03', 'https://drive.google.com/file/d/F5/view', 'e.pdf');
`);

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
  ["fp:" + FP_SUB]: JSON.stringify({ tg_id: 111, created_at: "2026-11-26" }),
  ["fp:" + FP_OTHER]: JSON.stringify({ tg_id: 222, created_at: "2026-11-26" }),
  ["fp:" + FP_OWNER]: JSON.stringify({ tg_id: OWNER_ID, created_at: "2026-11-26" }),
});

async function call(env, path, headers = {}) {
  const req = new Request("https://example.com" + path, { method: "GET", headers });
  const res = await onRequest({ request: req, env, params: {} });
  return { status: res.status, body: await res.json() };
}
const env = (extra = {}) => ({ TG_D1: mockD1(db), RLIBOOK_KV: KV, RLIBOOK_OWNER_ID: String(OWNER_ID), ...extra });
const ids = (body) => (body.libraries || []).map((l) => l.folder_id);

// 1. Anonymous: public only, with count + samples.
{
  const { status, body } = await call(env(), "/api/drive-libraries");
  check("1a status 200", status === 200, `got ${status}`);
  check("1b ok:true + registry:true", body.ok === true && body.registry === true);
  check("1c anonymous sees only the public library", JSON.stringify(ids(body)) === JSON.stringify([F_PUB]), JSON.stringify(ids(body)));
  const pub = body.libraries[0];
  check("1d count + samples", pub.count === 1 && pub.samples.includes("نزهة الزمان"), JSON.stringify(pub));
  check("1e mine:false for anonymous", pub.mine === false);
  check("1f collection:'project' on the project library", pub.collection === "project", JSON.stringify(pub));
}
// 2. Submitter sees their private + pending (mine:true) AND their
//    unavailable library (mine:true, with unavailable_since) — the
//    silent disappearance is gone (user decision 2026-12-01).
{
  const { body } = await call(env(), "/api/drive-libraries?fp=" + FP_SUB);
  check("2a submitter sees all four", ids(body).length === 4, JSON.stringify(ids(body)));
  const priv = body.libraries.find((l) => l.folder_id === F_PRIV);
  check("2b private row mine:true", priv && priv.mine === true && priv.visibility === "private");
  check("2b2 private row collection:null (not a project library)", priv && priv.collection === null, JSON.stringify(priv));
  check("2c pending row present for submitter", body.libraries.some((l) => l.folder_id === F_PEND));
  const unav = body.libraries.find((l) => l.folder_id === F_UNAV);
  check("2d unavailable row mine:true with unavailable_since",
    unav && unav.mine === true && unav.visibility === "unavailable"
    && unav.unavailable_since === "2026-11-30T04:05:00Z", JSON.stringify(unav));
}
// 3. Another user sees public only.
{
  const { body } = await call(env(), "/api/drive-libraries?fp=" + FP_OTHER);
  check("3a other user sees public only", JSON.stringify(ids(body)) === JSON.stringify([F_PUB]), JSON.stringify(ids(body)));
}
// 4. Owner sees pending (review) but not another user's private.
{
  const { body } = await call(env(), "/api/drive-libraries?fp=" + FP_OWNER);
  check("4a owner sees pending", ids(body).includes(F_PEND), JSON.stringify(ids(body)));
  check("4b owner does NOT see private", !ids(body).includes(F_PRIV));
}
// 5. No D1 binding -> 503; no registry table -> honest empty list.
{
  const { status, body } = await call({ RLIBOOK_KV: KV }, "/api/drive-libraries");
  check("5a missing D1 -> 503", status === 503 && body.ok === false, `status=${status}`);
  const empty = new DatabaseSync(":memory:");
  empty.exec("CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT, source TEXT)");
  const { status: s2, body: b2 } = await call({ TG_D1: mockD1(empty), RLIBOOK_KV: KV }, "/api/drive-libraries");
  check("5b missing registry table -> ok:true, empty, registry:false",
    s2 === 200 && b2.ok === true && b2.libraries.length === 0 && b2.registry === false,
    `status=${s2} ${JSON.stringify(b2)}`);
}
// 6. POST -> 405.
{
  const req = new Request("https://example.com/api/drive-libraries", { method: "POST" });
  const res = await onRequest({ request: req, env: env(), params: {} });
  check("6a POST -> 405", res.status === 405, `status=${res.status}`);
}
// 7. rlb_fp cookie fallback (WAVE 7, A3): no ?fp= -> the cookie is
// read server-side and verified through the same KV lookup; ?fp=
// wins when present; unknown/malformed cookie -> anonymous.
const FP_UNKNOWN = "DDDDDDDDDDDDDDDDDDDDDD"; // 22 chars, not in KV
{
  const { body } = await call(env(), "/api/drive-libraries", { Cookie: "rlb_fp=" + FP_SUB });
  check("7a cookie-only submitter sees all four", ids(body).length === 4, JSON.stringify(ids(body)));
  const priv = body.libraries.find((l) => l.folder_id === F_PRIV);
  check("7a2 cookie-only private row mine:true", priv && priv.mine === true);
  const { body: oth } = await call(env(), "/api/drive-libraries", { Cookie: "rlb_fp=" + FP_OTHER });
  check("7b cookie-only stranger sees public only", JSON.stringify(ids(oth)) === JSON.stringify([F_PUB]), JSON.stringify(ids(oth)));
  const { status: sUnk, body: unk } = await call(env(), "/api/drive-libraries", { Cookie: "rlb_fp=" + FP_UNKNOWN });
  check("7c unknown cookie -> 200, public only (fail closed)", sUnk === 200 && JSON.stringify(ids(unk)) === JSON.stringify([F_PUB]), `status=${sUnk} ${JSON.stringify(ids(unk))}`);
  const { body: win } = await call(env(), "/api/drive-libraries?fp=" + FP_OTHER, { Cookie: "rlb_fp=" + FP_SUB });
  check("7d ?fp= wins over cookie (?fp= stranger + cookie submitter -> public only)",
    JSON.stringify(ids(win)) === JSON.stringify([F_PUB]), JSON.stringify(ids(win)));
  const { body: win2 } = await call(env(), "/api/drive-libraries?fp=" + FP_SUB, { Cookie: "rlb_fp=" + FP_OTHER });
  check("7e ?fp= wins over cookie (?fp= submitter + cookie stranger -> all four)",
    ids(win2).length === 4, JSON.stringify(ids(win2)));
  const { status: sBad, body: bad } = await call(env(), "/api/drive-libraries", { Cookie: "rlb_fp=%ZZ; other=x" });
  check("7f malformed cookie -> 200, public only (never a 500)", sBad === 200 && JSON.stringify(ids(bad)) === JSON.stringify([F_PUB]), `status=${sBad} ${JSON.stringify(ids(bad))}`);
  const { body: noc } = await call(env(), "/api/drive-libraries", { Cookie: "other=1; session=abc" });
  check("7g unrelated cookies only -> public only", JSON.stringify(ids(noc)) === JSON.stringify([F_PUB]), JSON.stringify(ids(noc)));
}
// 8. Removed libraries: invisible to EVERYONE — submitter and
// owner included (the books rows stay in D1, but no surface lists
// them). Unavailable is the one exception (user decision
// 2026-12-01): the SUBMITTER sees it (with the badge), everyone
// else does not. And `mine` is strictly a submitter match: the
// owner viewing a NULL-submitter public library gets mine:false.
{
  const { body: sub } = await call(env(), "/api/drive-libraries?fp=" + FP_SUB);
  check("8a submitter does NOT see removed", !ids(sub).includes(F_REM), JSON.stringify(ids(sub)));
  check("8b submitter DOES see their unavailable library",
    ids(sub).includes(F_UNAV), JSON.stringify(ids(sub)));
  const { body: own } = await call(env(), "/api/drive-libraries?fp=" + FP_OWNER);
  check("8c owner does NOT see removed", !ids(own).includes(F_REM), JSON.stringify(ids(own)));
  check("8d owner does NOT see unavailable", !ids(own).includes(F_UNAV));
  const pubOwn = own.libraries.find((l) => l.folder_id === F_PUB);
  check("8e owner on NULL-submitter public library: mine:false",
    pubOwn && pubOwn.mine === false, JSON.stringify(pubOwn));
  const { body: oth } = await call(env(), "/api/drive-libraries?fp=" + FP_OTHER);
  check("8g stranger does NOT see unavailable", !ids(oth).includes(F_UNAV), JSON.stringify(ids(oth)));
  const pubOth = oth.libraries.find((l) => l.folder_id === F_PUB);
  check("8f stranger on public library: mine:false",
    pubOth && pubOth.mine === false, JSON.stringify(pubOth));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
