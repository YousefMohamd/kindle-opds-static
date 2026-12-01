// Tests for the Telegram acquisition feed (functions/opds/[[fp]].js,
// sub-route /opds/<fp>/telegram, 2026-12-01).
// Standalone Node script — run from the repo root:
//   node functions/opds/telegram.test.mjs
// No network, no production KV/D1, no deploy. Exit 0 = all pass.
//
// Pins: newest-first by id DESC, 50/page with next/prev links,
// NO channel names anywhere (no `source`, no t.me URL, no handle
// in any href), flagged/hidden rows excluded, no COUNT(*) in the
// D1 SQL, D1 failure -> 500 (never partial), no TG_D1 -> 503.

import { onRequest } from "./[[fp]].js";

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

// 120 fake Telegram rows, ids 1000..1119 (newest = highest id).
function makeRows(n = 120) {
  const rows = [];
  for (let i = 0; i < n; i++) {
    const id = 1000 + i;
    rows.push({
      id,
      title: "Book " + id,
      author: "Author " + id,
      ext: id % 2 ? "pdf" : "epub",
      size: "1.5 MB",
      date: "2026-11-30",
      url: "https://t.me/SomeChannel" + (id % 3) + "/" + (50000 + id),
    });
  }
  return rows;
}

function makeDb(rows, { throwOnQuery = false } = {}) {
  const seenSql = [];
  return {
    seenSql,
    prepare(sql) {
      seenSql.push(sql);
      return {
        bind(...args) {
          return {
            async all() {
              if (throwOnQuery) throw new Error("D1 down");
              const [limit, offset] = args;
              // rows arrive id ASC here on purpose: the SQL must
              // impose DESC itself (the fake applies it like D1).
              const sorted = [...rows].sort((a, b) => b.id - a.id);
              return { results: sorted.slice(offset, offset + limit) };
            },
          };
        },
      };
    },
  };
}

function makeKv(flagged = {}, hidden = {}) {
  return {
    async get(key) {
      if (key in flagged) return flagged[key];
      if (key in hidden) return hidden[key];
      return null;
    },
  };
}

async function call(env, path, segs) {
  const res = await onRequest({
    request: new Request("https://rlibook.tech" + path, { method: "GET" }),
    env,
    params: { fp: segs },
  });
  return { status: res.status, body: await res.text() };
}

const entries = (body) => [...body.matchAll(/<entry>/g)].length;
const titles = (body) => [...body.matchAll(/<title>([^<]*)<\/title>/g)].map((m) => m[1]);

// ================= 1. root feed links the Telegram section =========
console.log("1. Root feed:");
{
  const r = await call({ RLIBOOK_KV: makeKv() }, "/opds/" + FP + "/", [FP]);
  check("1a root 200", r.status === 200, "status=" + r.status);
  check("1b root has Telegram subsection",
    r.body.includes('href="/opds/' + FP + '/telegram"') && r.body.includes("Telegram — Newest First"));
}

// ================= 2. page 1 shape =================================
console.log("2. Page 1:");
{
  const rows = makeRows();
  const db = makeDb(rows);
  const env = { TG_D1: db, RLIBOOK_KV: makeKv() };
  const r = await call(env, "/opds/" + FP + "/telegram", [FP, "telegram"]);
  check("2a 200", r.status === 200, "status=" + r.status);
  check("2b 50 entries", entries(r.body) === 50, "entries=" + entries(r.body));
  const t = titles(r.body);
  check("2c newest first (Book 1119 before Book 1118)",
    r.body.indexOf("Book 1119") < r.body.indexOf("Book 1118"));
  check("2d first entry is the newest id", t[1] === "Book 1119", "first=" + t[1]);
  check("2e next link present, prev absent",
    r.body.includes('rel="next"') && r.body.includes("page=2") && !r.body.includes('rel="previous"'));
  check("2f no t.me URL anywhere", !r.body.includes("t.me"));
  check("2g no channel handle anywhere", !r.body.includes("SomeChannel"));
  check("2h no source text", !r.body.includes("source"));
  check("2i alternate link is handle-free /book?q=",
    r.body.includes('href="/book?q=Book%201119"'));
  check("2j no acquisition link (no direct download route is handle-free)",
    !r.body.includes("http://opds-spec.org/acquisition"));
  check("2k itemsPerPage 50", r.body.includes("<opds:itemsPerPage>50</opds:itemsPerPage>"));
  check("2l no totalResults (unknowable without COUNT)",
    !r.body.includes("totalResults"));
  const sql = db.seenSql.join("\n");
  check("2m SQL filters kind channel/group",
    sql.includes("kind IN ('channel', 'group')"), sql);
  check("2n SQL orders by id DESC", sql.includes("ORDER BY id DESC"));
  check("2o SQL uses LIMIT ? OFFSET ?", sql.includes("LIMIT ? OFFSET ?"));
  check("2p SQL has no COUNT", !/COUNT/i.test(sql));
}

// ================= 3. page 2 =======================================
console.log("3. Page 2:");
{
  const db = makeDb(makeRows());
  const env = { TG_D1: db, RLIBOOK_KV: makeKv() };
  const r = await call(env, "/opds/" + FP + "/telegram?page=2", [FP, "telegram"]);
  check("3a 200", r.status === 200, "status=" + r.status);
  check("3b 50 entries", entries(r.body) === 50, "entries=" + entries(r.body));
  check("3c first entry is id 1069", titles(r.body)[1] === "Book 1069", "first=" + titles(r.body)[1]);
  check("3d prev link to page 1 and next to page 3",
    r.body.includes('rel="previous"') && r.body.includes("page=1")
    && r.body.includes('rel="next"') && r.body.includes("page=3"));
}

// ================= 4. last partial page: no next ====================
console.log("4. Last page:");
{
  const db = makeDb(makeRows());
  const env = { TG_D1: db, RLIBOOK_KV: makeKv() };
  const r = await call(env, "/opds/" + FP + "/telegram?page=3", [FP, "telegram"]);
  check("4a 20 entries (120 rows)", entries(r.body) === 20, "entries=" + entries(r.body));
  check("4b no next link on a partial page", !r.body.includes('rel="next"'));
}

// ================= 5. flagged / hidden excluded ====================
console.log("5. Flagged/hidden:");
{
  const rows = makeRows(60);
  const db = makeDb(rows);
  // Book 1059 lives at t.me/SomeChannel0/51059; flag it. Book 1058
  // at t.me/SomeChannel2/51058; hide it.
  const kv = makeKv(
    { "flag:somechannel0:51059": "1" },
    { "hidden:somechannel2:51058": "1" },
  );
  const env = { TG_D1: db, RLIBOOK_KV: kv };
  const r = await call(env, "/opds/" + FP + "/telegram?page=1", [FP, "telegram"]);
  check("5a flagged book excluded", !r.body.includes("Book 1059"));
  check("5b hidden book excluded", !r.body.includes("Book 1058"));
  check("5c neighbours kept", r.body.includes("Book 1057") && r.body.includes("Book 1010"));
  check("5d 48 entries on the filtered page", entries(r.body) === 48, "entries=" + entries(r.body));
}

// ================= 6. empty title / author =========================
console.log("6. Empty fields:");
{
  const rows = [{
    id: 2000, title: "", author: "", ext: "pdf", size: "2.1 MB",
    date: "2026-11-30", url: "https://t.me/SomeChannel9/99999",
  }];
  const db = makeDb(rows);
  const env = { TG_D1: db, RLIBOOK_KV: makeKv() };
  const r = await call(env, "/opds/" + FP + "/telegram", [FP, "telegram"]);
  check("6a untitled fallback", r.body.includes("Untitled / بدون عنوان"));
  check("6b untitled links to the index, not /book?q=",
    r.body.includes('href="/telegram/"') && !r.body.includes("/book?q="));
  check("6c no empty author element", !r.body.includes("<author>"));
  check("6d urn uses the D1 id", r.body.includes("urn:rlibook:telegram:2000"));
}

// ================= 7. page param handling ==========================
console.log("7. Page param:");
{
  const db = makeDb(makeRows());
  const env = { TG_D1: db, RLIBOOK_KV: makeKv() };
  const bad = await call(env, "/opds/" + FP + "/telegram?page=abc", [FP, "telegram"]);
  check("7a non-numeric page -> page 1", bad.status === 200 && titles(bad.body)[1] === "Book 1119");
  const zero = await call(env, "/opds/" + FP + "/telegram?page=0", [FP, "telegram"]);
  check("7b page 0 -> 400", zero.status === 400, "status=" + zero.status);
  const huge = await call(env, "/opds/" + FP + "/telegram?page=99999", [FP, "telegram"]);
  check("7c page > max -> 400", huge.status === 400, "status=" + huge.status);
}

// ================= 8. D1 failure modes =============================
console.log("8. D1 failures:");
{
  const envNoDb = { RLIBOOK_KV: makeKv() };
  const r1 = await call(envNoDb, "/opds/" + FP + "/telegram", [FP, "telegram"]);
  check("8a no TG_D1 -> 503", r1.status === 503, "status=" + r1.status);
  const dbDown = makeDb(makeRows(), { throwOnQuery: true });
  const r2 = await call({ TG_D1: dbDown, RLIBOOK_KV: makeKv() },
    "/opds/" + FP + "/telegram", [FP, "telegram"]);
  check("8b D1 throw -> 500, never partial", r2.status === 500, "status=" + r2.status);
}

// ================= 9. unverified fingerprint still serves ==========
console.log("9. Public data:");
{
  const db = makeDb(makeRows(5));
  // KV returns null for fp:<FP> -> unverified, like the public
  // libraries in the root feed.
  const r = await call({ TG_D1: db, RLIBOOK_KV: makeKv() },
    "/opds/" + FP + "/telegram", [FP, "telegram"]);
  check("9a unverified fp still gets the feed", r.status === 200 && entries(r.body) === 5,
    "status=" + r.status + " entries=" + entries(r.body));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
