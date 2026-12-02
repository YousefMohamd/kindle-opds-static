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
  check("2j no acquisition link for an UNVERIFIED fingerprint (KOReader fix A mints verified-only)",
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

// ================= 10. KOReader fix A: acquisition links ============
console.log("10. KOReader fix A — /api/opds-dl acquisition links:");
{
  // A KV that verifies the fingerprint (fp:<FP> -> { tg_id }).
  const verifiedKv = {
    async get(key) {
      if (key === "fp:" + FP) return JSON.stringify({ tg_id: 111, created_at: "2026-12-01T00:00:00Z" });
      return null;
    },
  };
  const rows = makeRows(5);
  const db = makeDb(rows);
  const env = { TG_D1: db, RLIBOOK_KV: verifiedKv, PROXY_SIGNING_KEY: "test-signing-key" };
  const r = await call(env, "/opds/" + FP + "/telegram", [FP, "telegram"]);
  check("10a verified feed 200", r.status === 200, "status=" + r.status);
  check("10b every entry carries an acquisition link",
    (r.body.match(/http:\/\/opds-spec.org\/acquisition/g) || []).length === 5);
  const hrefs = [...r.body.matchAll(/rel="http:\/\/opds-spec.org\/acquisition" href="([^"]+)"/g)].map((m) => m[1]);
  check("10c links are /api/opds-dl?id=<D1 id>&f=<fmt>&t=<token>",
    hrefs.length === 5 && hrefs.every((h) => /^\/api\/opds-dl\?id=\d+&amp;f=(epub|pdf)&amp;t=v1\./.test(h)),
    hrefs[0] || "");
  check("10d newest entry links its own D1 id (1004 is an epub row)",
    hrefs[0].includes("id=1004") && hrefs[0].includes("f=epub"), hrefs[0] || "");
  check("10e no channel handle in any href (no-channel-names rule)",
    !hrefs.some((h) => h.includes("SomeChannel")));
  check("10f no t.me URL anywhere, even with links present", !r.body.includes("t.me"));
  // The token payload itself must not hide a handle either.
  const tok = decodeURIComponent(hrefs[0].split("&amp;t=")[1]);
  const payloadJson = Buffer.from(
    tok.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"), "base64",
  ).toString("utf8");
  check("10g token payload is id+format+purpose only (no handle)",
    payloadJson.includes('"id":1004') && !payloadJson.includes("SomeChannel") && !payloadJson.includes('"h"'),
    payloadJson);
  check("10h alternate /book?q= link still present alongside the acquisition link",
    r.body.includes('href="/book?q=Book%201004"'));
  // Verified but no signing key -> no links (old behaviour).
  const noKey = await call(
    { TG_D1: makeDb(makeRows(5)), RLIBOOK_KV: verifiedKv },
    "/opds/" + FP + "/telegram", [FP, "telegram"]);
  check("10i verified but no signing key -> no acquisition links",
    !noKey.body.includes("http://opds-spec.org/acquisition"));
}

// ================= 11. Compression DPI links (Item 1) =============
console.log("11. Compression DPI links (Item 1):");
{
  // A KV that verifies the fingerprint (fp:<FP> -> { tg_id }).
  const verifiedKv = {
    async get(key) {
      if (key === "fp:" + FP) return JSON.stringify({ tg_id: 111, created_at: "2026-12-01T00:00:00Z" });
      return null;
    },
  };
  const CONV_URL = "https://converter.test";
  const convEnv = (db) => ({
    TG_D1: db, RLIBOOK_KV: verifiedKv,
    PROXY_SIGNING_KEY: "test-signing-key",
    CONVERTER_URL: CONV_URL, CONVERTER_SECRET: "s3cret",
  });
  const acqLinks = (body) => [...body.matchAll(
    /rel="http:\/\/opds-spec.org\/acquisition" href="([^"]+)" type="[^"]+"(?: title="([^"]+)")?/g,
  )].map((m) => ({ href: m[1], title: m[2] || null }));
  function customRows(list) {
    return list.map((r, i) => ({
      id: 2000 + i,
      title: "Book " + (2000 + i),
      author: "Author",
      ext: r.ext || "epub",
      size: r.size,
      date: "2026-11-30",
      url: "https://t.me/SomeChannel9/" + (60000 + i),
    }));
  }

  // 11a. Verified + converter + 1.5 MB rows -> FOUR links per entry
  // (original + one per DPI), each with a distinct title.
  const r = await call(convEnv(makeDb(makeRows(5))),
    "/opds/" + FP + "/telegram", [FP, "telegram"]);
  const links = acqLinks(r.body);
  check("11a verified + converter + 1.5 MB -> 20 acquisition links (5 entries x 4)",
    r.status === 200 && links.length === 20, `status=${r.status} links=${links.length}`);
  const titles = links.map((l) => l.title);
  check("11a every link has a distinct title within its entry",
    links.every((l) => l.title)
    && titles.filter((t) => t === "الملف الأصلي (بدون ضغط)").length === 5
    && titles.filter((t) => t === "150 DPI ✅ موصى به").length === 5
    && titles.filter((t) => t === "100 DPI").length === 5
    && titles.filter((t) => t === "72 DPI").length === 5,
    titles.join(" | "));
  check("11a original links carry no dpi param; variants carry &dpi=150/100/72",
    links.filter((l) => !l.href.includes("dpi=")).length === 5
    && links.filter((l) => l.href.includes("&amp;dpi=150")).length === 5
    && links.filter((l) => l.href.includes("&amp;dpi=100")).length === 5
    && links.filter((l) => l.href.includes("&amp;dpi=72")).length === 5,
    links[0] && links[0].href);
  check("11a all links ride /api/opds-dl (fix A route), no handle, no t.me",
    links.every((l) => l.href.startsWith("/api/opds-dl?id="))
    && !r.body.includes("SomeChannel") && !r.body.includes("t.me"));

  // 11b. Verified, NO converter -> one link per entry, no titles.
  const noConv = await call(
    { TG_D1: makeDb(makeRows(5)), RLIBOOK_KV: verifiedKv, PROXY_SIGNING_KEY: "test-signing-key" },
    "/opds/" + FP + "/telegram", [FP, "telegram"]);
  const linksB = acqLinks(noConv.body);
  check("11b no converter -> 5 links (one per entry), no titles",
    noConv.status === 200 && linksB.length === 5 && linksB.every((l) => l.title === null),
    `links=${linksB.length}`);

  // 11c. Small files (800 KB) + converter -> one link per entry.
  const small = await call(convEnv(makeDb(customRows([
    { size: "800 KB" }, { size: "800 KB" }, { size: "800 KB" },
  ]))), "/opds/" + FP + "/telegram", [FP, "telegram"]);
  check("11c 800 KB rows + converter -> 3 links (one per entry)",
    acqLinks(small.body).length === 3, `links=${acqLinks(small.body).length}`);

  // 11d. Unknown size + converter -> four links per entry (ask rule).
  const unknown = await call(convEnv(makeDb(customRows([
    { size: undefined }, { size: "" },
  ]))), "/opds/" + FP + "/telegram", [FP, "telegram"]);
  check("11d unknown-size rows + converter -> 8 links (2 entries x 4)",
    acqLinks(unknown.body).length === 8, `links=${acqLinks(unknown.body).length}`);

  // 11e. MOBI rows + converter -> one link per entry (not compressible).
  const mobi = await call(convEnv(makeDb(customRows([
    { ext: "mobi", size: "5.0 MB" }, { ext: "mobi", size: "5.0 MB" },
  ]))), "/opds/" + FP + "/telegram", [FP, "telegram"]);
  check("11e MOBI rows + converter -> 2 links (one per entry)",
    acqLinks(mobi.body).length === 2, `links=${acqLinks(mobi.body).length}`);

  // 11f. Unverified fingerprint + converter -> no links (fix A gate).
  const unv = await call(
    { TG_D1: makeDb(makeRows(5)), RLIBOOK_KV: makeKv(), PROXY_SIGNING_KEY: "test-signing-key", CONVERTER_URL: CONV_URL, CONVERTER_SECRET: "s3cret" },
    "/opds/" + FP + "/telegram", [FP, "telegram"]);
  check("11f unverified fp + converter -> no acquisition links",
    unv.status === 200 && acqLinks(unv.body).length === 0,
    `links=${acqLinks(unv.body).length}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
