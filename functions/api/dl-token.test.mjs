// Test for the download-token issuer (functions/api/dl-token.js).
// Standalone Node script — run from the repo root:
//   node functions/api/dl-token.test.mjs
//
// This closes the gap the design found: dl-token.js previously had
// NO dedicated test file (makeToken was covered only indirectly via
// send-to-kindle.test.mjs). It imports the real Function module,
// wraps it in a minimal mock of the Pages Function environment
// (env.RLIBOOK_KV as a Map, env as plain vars), and calls onRequest()
// over HTTP semantics. It asserts:
//   1. makeToken round-trip: the token verifies against a
//      re-computed HMAC (node:crypto), and the payload decodes to
//      the expected fields (sorted-keys JSON, 600 s TTL default);
//   2. OPDS books (lib+id) are accepted; bad lib / bad id / bad
//      format -> 400 with the right error;
//   3. the legacy Telegram form (h+p, no lib) is unchanged;
//   4. flag is badge-only (flag policy 2026-12-01): a KV `flag:`
//      key present -> the book still mints normally (200, token +
//      short link) and consumes quota like any other mint;
//   5. mint caps: 6th mint from one IP in a day -> 429 (5/day for
//      everyone — anonymous, per-IP and fingerprinted alike);
//      a refused mint does not consume quota;
//   6. PROXY_SIGNING_KEY unset -> 503; proxy base unset -> 503 for
//      Telegram books but OPDS books still mint (url null, short
//      present); no KV binding -> mint still succeeds (fail open),
//      short null;
//   7. short links: a minted token carries a /k/<16-char> short
//      link that resolves (via resolveShortLink) to the right target
//   8. Single-use short links (resolveAndConsumeShortLink):
//   9. Personal books (2026-11-16): makeReaderToken own flag +
//      readerTokenOwn; isPersonalBook (fp -> tg_id -> priv title
//      match); mintTokenForBook own skips the mint caps but keeps
//      the hidden check; /api/dl-token end-to-end with fp+t
//      proving own.
//  10. Service-key exemption (E_LIMIT Option A, 2026-11-26): a
//      request with the right `Authorization: Bearer
//      <DL_TOKEN_SERVICE_KEY>` skips the per-IP counter (a second
//      fingerprint from the same IP still mints after the first
//      spent its 5) while the per-fingerprint cap still binds
//      (6th mint for one fp -> 429 mint_cap_user); a wrong key or
//      an unset secret falls through to the normal IP-counted
//      path; the hidden gate still refuses service mints.
//  11. Drive flag is badge-only (flag policy 2026-12-01): a KV
//      `flag:drive:<fileId>` key no longer refuses the mint for
//      lib=drive OR for khazendar / sahwa / electronic (same file,
//      same key — the flag is on the Drive file, not the library);
//      flagged drive-kind books mint normally and consume quota;
//      Hindawi / DOAB are never flagged.
//  12. Drive visibility gate (WAVE 7 follow-up A4): a private
//      Drive book mints only for its submitter (pending: + the
//      owner) — 403 "private_library", no token, no quota burned;
//      public / legacy (no registry row) / unindexed / no-D1 /
//      D1-error mint unchanged (fail open, D's helper semantics);
//      the service key does not bypass it; viewerTgIdFromFp
//      mirrors drive-libraries.js verifyFingerprint.
//  13. Owner exemption (2026-12-05): the owner's fingerprint
//      (KV fp:<fp> -> tg_id == RLIBOOK_OWNER_ID) skips all mint
//      counters (8 mints ok, no dlt: keys written); another user's
//      fp or an unknown fp stays capped; the hidden gate still
//      refuses the owner.
// Exit 0 = all pass; non-zero = failure. No network, no production
// KV, no deploy. The signing key below is FAKE test data.

import { createHmac } from "node:crypto";
import {
  onRequest,
  makeToken,
  parseBookParams,
  resolveOpdsAcquisitionUrl,
  makeShortCode,
  resolveShortLink,
  resolveAndConsumeShortLink,
  storeShortLink,
  isFlaggedBook,
  isFlaggedDriveBook,
  isHiddenBook,
  MINT_CAP_PER_IP,
  MINT_CAP_ANONYMOUS,
  MINT_CAP_FINGERPRINTED,
  makeReaderToken,
  verifyReaderToken,
  readerTokenOwn,
  isPersonalBook,
  mintTokenForBook,
  READER_TOKEN_TTL_SECONDS,
  timingSafeEqual,
  isServiceKeyRequest,
  isOwnerFingerprint,
  viewerTgIdFromFp,
  driveFileUrl,
  driveBookLibrary,
  driveLibraryAllows,
  issueShortLink,
  verifyDownloadToken,
} from "./dl-token.js";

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

const KEY = "test_signing_key_0123456789abcdef";
const PROXY = "https://proxy.example.test";

function b64urlDecode(s) {
  return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}

function verifyHmac(token, key) {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  const expect = createHmac("sha256", key).update(parts[1]).digest("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  if (expect !== parts[2]) return null;
  return JSON.parse(b64urlDecode(parts[1]));
}

async function call(params, env, ip = "1.2.3.4", extraHeaders = {}) {
  const url = "https://rlibook.tech/api/dl-token?" + new URLSearchParams(params).toString();
  const res = await onRequest({
    request: new Request(url, { method: "GET", headers: { "cf-connecting-ip": ip, ...extraHeaders } }),
    env,
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body, cache: res.headers.get("cache-control") };
}

const SVC_KEY = "svc-test-key-0123456789abcdef";
const svcAuth = { Authorization: "Bearer " + SVC_KEY };

// ================= 1. makeToken round-trip ===========================
console.log("1. makeToken round-trip:");
{
  const now = 1790000000;
  const token = await makeToken(KEY, "khazendar", 12345, "epub", 600, now);
  const payload = verifyHmac(token, KEY);
  check("1a token verifies against a re-computed HMAC", payload !== null);
  check("1b payload fields (exp/f/h/p, sorted-keys JSON)",
    payload && payload.exp === now + 600 && payload.f === "epub"
    && payload.h === "khazendar" && payload.p === 12345,
    JSON.stringify(payload));
  check("1c wrong key does not verify", verifyHmac(token, "another_key") === null);
  check("1d tampered payload does not verify",
    verifyHmac(token.slice(0, -2) + "xx", KEY) === null);
  const opdsToken = await makeToken(KEY, "hindawi", "13028368", "epub", 600, now);
  const opdsPayload = verifyHmac(opdsToken, KEY);
  check("1e OPDS token: p is the book-id STRING, still verifies",
    opdsPayload !== null && opdsPayload.h === "hindawi" && opdsPayload.p === "13028368",
    JSON.stringify(opdsPayload));
}

// ================= 2. OPDS acceptance + validation ===================
console.log("2. OPDS acceptance + validation:");
{
  const kv = makeKv();
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  const r = await call({ lib: "hindawi", id: "13028368", f: "epub" }, env, "10.0.0.1");
  check("2a OPDS book mints: 200 ok", r.status === 200 && r.body.ok === true, "status " + r.status);
  check("2a OPDS token verifies", r.body.token && verifyHmac(r.body.token, KEY) !== null);
  check("2a OPDS url is null (proxy cannot serve OPDS yet)",
    r.body.url === null, "url=" + r.body.url);
  check("2a OPDS short link present (/k/<16 chars>)",
    typeof r.body.short === "string" && /^\/k\/[A-Za-z0-9]{16}$/.test(r.body.short),
    r.body.short);
  check("2a OPDS short resolves to the Hindawi acquisition URL",
    (await resolveShortLink(env, r.body.short.slice(3)))?.url
      === "https://www.hindawi.org/books/13028368.epub");
  check("2a ttl 600, exp = now + 600",
    r.body.ttl === 600 && Math.abs(r.body.exp - Math.floor(Date.now() / 1000) - 600) <= 5,
    JSON.stringify({ ttl: r.body.ttl, exp: r.body.exp }));
  check("2a cache-control: no-store", r.cache === "no-store", r.cache);
}
// 2a-drive. lib=drive (WAVE 7, wave-7 child A — the OPDS one-liner):
// the generic Drive entry in OPDS_LIBS unlocks the mint path for
// kind='drive' search results. Mocked env only — no live mint, no
// quota burned.
{
  const kv = makeKv();
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  const r = await call({ lib: "drive", id: "DRIVEPUBFILEID001", f: "epub" }, env, "10.0.0.9");
  check("2a-drive lib=drive mints: 200 ok", r.status === 200 && r.body.ok === true, "status " + r.status);
  const payload = r.body.token && verifyHmac(r.body.token, KEY);
  check("2a-drive token payload: h=drive, p is the file-id STRING",
    payload !== null && payload.h === "drive" && payload.p === "DRIVEPUBFILEID001",
    JSON.stringify(payload));
  check("2a-drive url is null (OPDS: no proxy URL; the short link is the path)",
    r.body.url === null, "url=" + r.body.url);
  check("2a-drive short link present (/k/<16 chars>)",
    typeof r.body.short === "string" && /^\/k\/[A-Za-z0-9]{16}$/.test(r.body.short),
    r.body.short);
  check("2a-drive short resolves to the Drive uc download URL",
    (await resolveShortLink(env, r.body.short.slice(3)))?.url
      === "https://drive.google.com/uc?id=DRIVEPUBFILEID001&export=download");
  const badDrive = await call({ lib: "drive", id: "short", f: "epub" }, env, "10.0.0.10");
  check("2a-drive bad drive id (too short) -> 400 bad_id",
    badDrive.status === 400 && badDrive.body.error === "bad_id", JSON.stringify(badDrive.body));
  check("2a-drive parseBookParams lib=drive -> kind opds, lib drive",
    (() => { const b = parseBookParams(new URLSearchParams("lib=drive&id=DRIVEPUBFILEID001&f=pdf")); return b.ok && b.kind === "opds" && b.lib === "drive" && b.id === "DRIVEPUBFILEID001" && b.fmt === "pdf"; })());
  check("2a-drive resolveOpdsAcquisitionUrl drive -> uc URL",
    resolveOpdsAcquisitionUrl("drive", "DRIVEPUBFILEID001")
    === "https://drive.google.com/uc?id=DRIVEPUBFILEID001&export=download");
  check("2a-drive resolveOpdsAcquisitionUrl bad drive id -> null",
    resolveOpdsAcquisitionUrl("drive", "short") === null);
}
// 2a-ia. lib=ia (SOURCE 1, 2026-12-08): the id IS the direct
// archive.org file URL — the mint + /k/ short link resolve it
// as-is (same shape as DOAB), no new fetch path.
{
  const kv = makeKv();
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  const IA_URL = "https://archive.org/download/Alf-Layla-Cairo/%D8%A7%D9%84%D9%81.pdf";
  const r = await call({ lib: "ia", id: IA_URL, f: "pdf" }, env, "10.0.0.11");
  check("2a-ia lib=ia mints: 200 ok", r.status === 200 && r.body.ok === true, "status " + r.status);
  check("2a-ia url is null (OPDS: no proxy URL; the short link is the path)",
    r.body.url === null, "url=" + r.body.url);
  check("2a-ia short resolves to the archive.org download URL",
    (await resolveShortLink(env, r.body.short.slice(3)))?.url === IA_URL);
  check("2a-ia resolveOpdsAcquisitionUrl ia -> the URL as-is",
    resolveOpdsAcquisitionUrl("ia", IA_URL) === IA_URL);
  check("2a-ia resolveOpdsAcquisitionUrl bad id -> null",
    resolveOpdsAcquisitionUrl("ia", "not a url") === null);
}
// 2a-ol. lib=ol (SOURCE 2, 2026-12-08): the id IS the direct
// archive.org file URL — the mint + /k/ short link resolve it
// as-is (same shape as IA/DOAB), no new fetch path.
{
  const kv = makeKv();
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  const OL_URL = "https://archive.org/download/miramar00mahf/miramar00mahf_epub.epub";
  const r = await call({ lib: "ol", id: OL_URL, f: "epub" }, env, "10.0.0.12");
  check("2a-ol lib=ol mints: 200 ok", r.status === 200 && r.body.ok === true, "status " + r.status);
  check("2a-ol url is null (OPDS: no proxy URL; the short link is the path)",
    r.body.url === null, "url=" + r.body.url);
  check("2a-ol short resolves to the archive.org download URL",
    (await resolveShortLink(env, r.body.short.slice(3)))?.url === OL_URL);
  check("2a-ol resolveOpdsAcquisitionUrl ol -> the URL as-is",
    resolveOpdsAcquisitionUrl("ol", OL_URL) === OL_URL);
  check("2a-ol resolveOpdsAcquisitionUrl bad id -> null",
    resolveOpdsAcquisitionUrl("ol", "not a url") === null);
}
// 2a-gb. lib=gutenberg (SOURCE 3, 2026-12-08): the id IS the direct
// gutenberg.org EPUB URL — the mint + /k/ short link resolve it
// as-is (same shape as IA/OL/DOAB), no new fetch path.
{
  const kv = makeKv();
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  const GB_URL = "https://www.gutenberg.org/ebooks/1342.epub3.images";
  const r = await call({ lib: "gutenberg", id: GB_URL, f: "epub" }, env, "10.0.0.13");
  check("2a-gb lib=gutenberg mints: 200 ok", r.status === 200 && r.body.ok === true, "status " + r.status);
  check("2a-gb url is null (OPDS: no proxy URL; the short link is the path)",
    r.body.url === null, "url=" + r.body.url);
  check("2a-gb short resolves to the gutenberg.org EPUB URL",
    (await resolveShortLink(env, r.body.short.slice(3)))?.url === GB_URL);
  check("2a-gb resolveOpdsAcquisitionUrl gutenberg -> the URL as-is",
    resolveOpdsAcquisitionUrl("gutenberg", GB_URL) === GB_URL);
  check("2a-gb resolveOpdsAcquisitionUrl bad id -> null",
    resolveOpdsAcquisitionUrl("gutenberg", "not a url") === null);
}
// 2a-wsar. lib=wsar (SOURCE 4, 2026-12-08): the id IS the ws-export
// EPUB URL — the mint + /k/ short link resolve it as-is (same shape
// as IA/OL/DOAB), no new fetch path.
{
  const kv = makeKv();
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  const WS_URL = "https://ws-export.wmcloud.org/?format=epub&lang=ar&page=Test_Book";
  const r = await call({ lib: "wsar", id: WS_URL, f: "epub" }, env, "10.0.0.14");
  check("2a-wsar lib=wsar mints: 200 ok", r.status === 200 && r.body.ok === true, "status " + r.status);
  check("2a-wsar url is null (OPDS: no proxy URL; the short link is the path)",
    r.body.url === null, "url=" + r.body.url);
  check("2a-wsar short resolves to the ws-export EPUB URL",
    (await resolveShortLink(env, r.body.short.slice(3)))?.url === WS_URL);
  check("2a-wsar resolveOpdsAcquisitionUrl wsar -> the URL as-is",
    resolveOpdsAcquisitionUrl("wsar", WS_URL) === WS_URL);
  check("2a-wsar resolveOpdsAcquisitionUrl bad id -> null",
    resolveOpdsAcquisitionUrl("wsar", "not a url") === null);
}
{
  const env = { RLIBOOK_KV: makeKv(), PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  const badLib = await call({ lib: "nope", id: "1234567890", f: "epub" }, env, "10.0.0.2");
  check("2b bad lib -> 400 bad_lib",
    badLib.status === 400 && badLib.body.error === "bad_lib", JSON.stringify(badLib.body));
  const badId = await call({ lib: "khazendar", id: "a b", f: "epub" }, env, "10.0.0.3");
  check("2c bad drive id -> 400 bad_id",
    badId.status === 400 && badId.body.error === "bad_id", JSON.stringify(badId.body));
  const badHindawi = await call({ lib: "hindawi", id: "abc", f: "epub" }, env, "10.0.0.4");
  check("2d bad hindawi id -> 400 bad_id",
    badHindawi.status === 400 && badHindawi.body.error === "bad_id", JSON.stringify(badHindawi.body));
  const badFmt = await call({ lib: "hindawi", id: "13028368", f: "exe" }, env, "10.0.0.5");
  check("2e bad format -> 400 bad_format",
    badFmt.status === 400 && badFmt.body.error === "bad_format", JSON.stringify(badFmt.body));
  const docx = await call({ lib: "tg", h: "kotobkhana", p: "7559", f: "docx" }, env, "10.0.0.7");
  check("2e2 doc/docx mint: 200 ok (book cards link them; send-to-kindle accepts them)",
    docx.status === 200 && docx.body.ok === true, JSON.stringify(docx.body));
  const doc = await call({ lib: "tg", h: "kotobkhana", p: "7559", f: "doc" }, env, "10.0.0.8");
  check("2e3 doc mints: 200 ok",
    doc.status === 200 && doc.body.ok === true, JSON.stringify(doc.body));
  const noFmt = await call({ lib: "hindawi", id: "13028368" }, env, "10.0.0.6");
  check("2f missing format -> 400 bad_format (the API requires f=)",
    noFmt.status === 400 && noFmt.body.error === "bad_format", JSON.stringify(noFmt.body));
  check("2g resolveOpdsAcquisitionUrl drive",
    resolveOpdsAcquisitionUrl("khazendar", "1MPnTH-P5PD3KCwkQd8Swayi2my_RD1Uq")
    === "https://drive.google.com/uc?id=1MPnTH-P5PD3KCwkQd8Swayi2my_RD1Uq&export=download");
  check("2g resolveOpdsAcquisitionUrl doab",
    resolveOpdsAcquisitionUrl("doab", "https://library.oapen.org/x.epub")
    === "https://library.oapen.org/x.epub");
  check("2g resolveOpdsAcquisitionUrl bad lib -> null",
    resolveOpdsAcquisitionUrl("nope", "123") === null);
}
{
  // parseBookParams unit: the delivery page + reader validate
  // identically to the API.
  const p = new URLSearchParams("lib=tg&h=KotobKhana&p=7559&f=EPUB");
  const b = parseBookParams(p);
  check("2h parseBookParams tg: handle lowercased, format lowercased",
    b.ok && b.kind === "tg" && b.handle === "kotobkhana" && b.postId === 7559 && b.fmt === "epub",
    JSON.stringify(b));
  check("2h parseBookParams default format fills a missing f=",
    parseBookParams(new URLSearchParams("lib=hindawi&id=13028368"), { defaultFormat: "epub" }).fmt === "epub");
  check("2h parseBookParams legacy h+p (no lib) is Telegram",
    parseBookParams(new URLSearchParams("h=kotobkhana&p=1&f=epub")).kind === "tg");
  check("2h parseBookParams no lib and no h -> bad_lib",
    parseBookParams(new URLSearchParams("f=epub")).error === "bad_lib");
}

// ================= 3. legacy Telegram form ===========================
console.log("3. Legacy Telegram form (h+p, no lib):");
{
  const kv = makeKv();
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  const r = await call({ h: "khazendar", p: "12345", f: "epub" }, env, "10.0.1.1");
  check("3a legacy form mints: 200 ok", r.status === 200 && r.body.ok === true, "status " + r.status);
  check("3a url is the ABSOLUTE /api/bot-dl route (2026-12-15: Bot API first, proxy fallback; absolute because the bot Worker fetches data.url server-side)",
    r.body.url === "https://rlibook.tech/api/bot-dl?t=" + encodeURIComponent(r.body.token),
    r.body.url);
  check("3a proxy_url keeps the signed proxy URL for server-side callers",
    r.body.proxy_url === PROXY + "/dl?h=khazendar&p=12345&f=epub&t=" + encodeURIComponent(r.body.token),
    r.body.proxy_url);
  check("3a short resolves to the bot-dl URL",
    (await resolveShortLink(env, r.body.short.slice(3)))?.url === r.body.url);
  const r2 = await call({ lib: "tg", h: "kotobkhana", p: "7559", f: "epub" }, env, "10.0.1.2");
  check("3b lib=tg form mints identically", r2.status === 200 && r2.body.ok === true);
  // Hyphenated private-channel slugs are valid channel keys: /kindle/get
  // 400'd them live while public handles minted fine. All four must mint.
  for (const [i, slug] of ["jami-al-kutub-al-musawwara", "bookstoragebox", "dar-maana", "al-suhuf-wal-majallat-al-ajnabiya"].entries()) {
    const rSlug = await call({ lib: "tg", h: slug, p: "123", f: "epub" }, env, `10.0.1.${10 + i}`);
    check(`3b-${i} hyphenated slug ${slug} mints`,
      rSlug.status === 200 && rSlug.body.ok === true
      && rSlug.body.url.startsWith("https://rlibook.tech/api/bot-dl?t=v1.")
      && rSlug.body.proxy_url.startsWith(PROXY + `/dl?h=${slug}&p=123&f=epub&t=`),
      `status=${rSlug.status} url=${rSlug.body.url}`);
  }
  const badHandle = await call({ h: "x", p: "1", f: "epub" }, env, "10.0.1.3");
  check("3c bad handle -> 400 bad_handle",
    badHandle.status === 400 && badHandle.body.error === "bad_handle", JSON.stringify(badHandle.body));
  const badPost = await call({ h: "kotobkhana", p: "0", f: "epub" }, env, "10.0.1.4");
  check("3d bad post id -> 400 bad_post_id",
    badPost.status === 400 && badPost.body.error === "bad_post_id", JSON.stringify(badPost.body));
}

// ================= 4. flag is badge-only ===========================
// Flag policy 2026-12-01: a flagged book mints like any other book
// (200, token + short link) and consumes quota like any other mint.
console.log("4. Flag is badge-only:");
{
  const kv = makeKv({ "flag:kotobkhana:7559": "1" });
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  const r = await call({ lib: "tg", h: "kotobkhana", p: "7559", f: "epub" }, env, "10.0.2.1");
  check("4a flagged Telegram book -> 200, token + short link",
    r.status === 200 && r.body.ok === true && !!r.body.token
    && typeof r.body.short === "string" && r.body.short.startsWith("/k/"),
    "status " + r.status + " " + JSON.stringify(r.body));
  // The flagged mint consumed one quota: the same IP gets 4 more
  // anonymous mints, not 5 (cap 5/day).
  let okCount = 0;
  for (let i = 0; i < 5; i++) {
    const rr = await call({ lib: "tg", h: "kotobkhana", p: String(9000 + i), f: "epub" }, env, "10.0.2.1");
    if (rr.status === 200) okCount++;
  }
  check("4b flagged mint consumed quota like a normal mint (4 of 5 left)",
    okCount === 4, "ok=" + okCount);
  const opds = await call({ lib: "hindawi", id: "13028368", f: "epub" }, env, "10.0.2.2");
  check("4c OPDS books are never flagged (PD/CC libraries)",
    opds.status === 200 && opds.body.ok === true, "status " + opds.status);
}

// ================= 4b. owner-hide denylist (Workstream 2b) =============
// An owner /hide sets `hidden:` — never a user report (an approved
// report sets `flag:` instead). The gate sits before any counter.
console.log("4b. Owner-hide denylist:");
{
  const kv = makeKv({ "hidden:kotobkhana:7559": "owner" });
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  const r = await call({ lib: "tg", h: "kotobkhana", p: "7559", f: "epub" }, env, "10.0.2.5");
  check("4d hidden Telegram book -> 403 hidden",
    r.status === 403 && r.body.error === "hidden", "status " + r.status + " " + JSON.stringify(r.body));
  check("4d hidden mint wrote no short link",
    ![...kv.map.keys()].some((k) => k.startsWith("k:")), [...kv.map.keys()].join(","));
  // The refusal burned no quota: 5 anonymous mints still succeed.
  let okCount = 0;
  for (let i = 0; i < 5; i++) {
    const rr = await call({ lib: "tg", h: "kotobkhana", p: String(9000 + i), f: "epub" }, env, "10.0.2.5");
    if (rr.status === 200) okCount++;
  }
  check("4e refused hidden mint burned no quota (5 anonymous mints still succeed)",
    okCount === 5, "ok=" + okCount);
  // A book with both keys gets "hidden": the flag never refuses
  // a mint (flag policy 2026-12-01), the hidden gate does.
  const kvBoth = makeKv({ "flag:kotobkhana:7559": "1", "hidden:kotobkhana:7559": "owner" });
  const envBoth = { RLIBOOK_KV: kvBoth, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  const rb = await call({ lib: "tg", h: "kotobkhana", p: "7559", f: "epub" }, envBoth, "10.0.2.6");
  check("4f flagged + hidden -> 403 hidden (hidden is the only gate)",
    rb.status === 403 && rb.body.error === "hidden", "status " + rb.status);
  // isHiddenBook unit checks (exported): present -> true, absent ->
  // false, no KV -> false, KV outage -> true (fail closed).
  check("4g isHiddenBook: key present -> true",
    (await isHiddenBook(env, "kotobkhana", 7559)) === true);
  check("4g isHiddenBook: key absent -> false",
    (await isHiddenBook(env, "kotobkhana", 7558)) === false);
  check("4g isHiddenBook: no KV binding -> false",
    (await isHiddenBook({}, "kotobkhana", 7559)) === false);
  check("4g isHiddenBook: KV outage -> true (fail closed)",
    (await isHiddenBook({ RLIBOOK_KV: { get: async () => { throw new Error("down"); } } }, "kotobkhana", 7559)) === true);
  check("4g isFlaggedBook: KV outage -> true (fail closed)",
    (await isFlaggedBook({ RLIBOOK_KV: { get: async () => { throw new Error("down"); } } }, "kotobkhana", 7559)) === true);
  // OPDS books are never hidden (no post identity).
  const opds = await call({ lib: "hindawi", id: "13028368", f: "epub" }, env, "10.0.2.7");
  check("4h OPDS books are never hidden",
    opds.status === 200 && opds.body.ok === true, "status " + opds.status);
}

// ================= 4c. Drive flag is badge-only ====================
// Flag policy 2026-12-01: a flagged Drive file mints like any
// other — the `flag:drive:<id>` key (same key send-to-kindle.js
// used to check) covers ALL drive-kind libs (drive, khazendar,
// sahwa, electronic) — the flag is on the Drive file, not the
// library that listed it — but it is a badge, not a gate.
console.log("4c. Drive flag is badge-only:");
{
  const kv = makeKv({ "flag:drive:DRIVEFLAGFILE01": "1" });
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  const r = await call({ lib: "drive", id: "DRIVEFLAGFILE01", f: "epub" }, env, "10.0.2.8");
  check("4c-a flagged Drive file -> 200, token + short link",
    r.status === 200 && r.body.ok === true && !!r.body.token
    && typeof r.body.short === "string" && r.body.short.startsWith("/k/"),
    "status " + r.status + " " + JSON.stringify(r.body));
  // The flagged mint consumed one quota: 4 anonymous mints left.
  let okCount = 0;
  for (let i = 0; i < 5; i++) {
    const rr = await call({ lib: "drive", id: "DRIVEOKFILE000" + i, f: "epub" }, env, "10.0.2.8");
    if (rr.status === 200) okCount++;
  }
  check("4c-b flagged Drive mint consumed quota like a normal mint (4 of 5 left)",
    okCount === 4, "ok=" + okCount);
  // Unflagged Drive file mints normally.
  const ok = await call({ lib: "drive", id: "DRIVEOKFILE0009", f: "epub" }, env, "10.0.2.9");
  check("4c-c unflagged Drive file -> 200, token + short link",
    ok.status === 200 && ok.body.ok === true && !!ok.body.token
    && typeof ok.body.short === "string" && ok.body.short.startsWith("/k/"),
    "status " + ok.status);
  // Same file, other drive-kind libs: the same key, the same
  // badge — every lib mints it normally.
  for (const lib of ["khazendar", "sahwa", "electronic"]) {
    const rr = await call({ lib, id: "DRIVEFLAGFILE01", f: "epub" }, env, "10.0.2.10");
    check(`4c-d flagged file via lib=${lib} -> 200 (same key, same file, badge only)`,
      rr.status === 200 && rr.body.ok === true, "status " + rr.status);
  }
  const okKhaz = await call({ lib: "khazendar", id: "DRIVEOKFILE0010", f: "epub" }, env, "10.0.2.10");
  check("4c-e unflagged khazendar file -> 200",
    okKhaz.status === 200 && okKhaz.body.ok === true, "status " + okKhaz.status);
  // Hindawi / DOAB are never flagged: a flag:drive key whose id
  // happens to equal a Hindawi numeric id must not refuse it.
  const kvH = makeKv({ "flag:drive:13028368": "1" });
  const envH = { RLIBOOK_KV: kvH, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  const hind = await call({ lib: "hindawi", id: "13028368", f: "epub" }, envH, "10.0.2.11");
  check("4c-f Hindawi book mints despite a flag:drive key for the same id (kind isolation)",
    hind.status === 200 && hind.body.ok === true, "status " + hind.status);
  // isFlaggedDriveBook units (exported): present -> true, absent ->
  // false, no KV -> false, KV outage -> true (fail closed).
  check("4c-g isFlaggedDriveBook: key present -> true",
    (await isFlaggedDriveBook(env, "DRIVEFLAGFILE01")) === true);
  check("4c-g isFlaggedDriveBook: key absent -> false",
    (await isFlaggedDriveBook(env, "DRIVEOKFILE0009")) === false);
  check("4c-g isFlaggedDriveBook: no KV binding -> false",
    (await isFlaggedDriveBook({}, "DRIVEFLAGFILE01")) === false);
  check("4c-g isFlaggedDriveBook: KV outage -> true (fail closed)",
    (await isFlaggedDriveBook({ RLIBOOK_KV: { get: async () => { throw new Error("down"); } } }, "DRIVEFLAGFILE01")) === true);
  // A flagged Drive file + service key mints normally (the
  // service key skips only the per-IP counter; there is no flag
  // gate any more).
  const envSvc = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY, DL_TOKEN_SERVICE_KEY: SVC_KEY };
  const svc = await call({ lib: "drive", id: "DRIVEFLAGFILE01", f: "epub", fp: "fp_svc_drive_1" }, envSvc, "10.0.2.12", svcAuth);
  check("4c-h flagged Drive file + service key -> 200",
    svc.status === 200 && svc.body.ok === true, "status " + svc.status);
  // Own-book rule, same as Telegram: a server-verified own file
  // skips the mint caps (there is no flag gate to skip any more —
  // flag policy 2026-12-01). Direct mintTokenForBook call:
  // own=true mints.
  const driveBook = { kind: "opds", lib: "drive", id: "DRIVEFLAGFILE01", fmt: "epub" };
  const ownMint = await mintTokenForBook(env, driveBook, { ip: "10.0.2.13", fp: "abc123", own: true });
  check("4c-i mintTokenForBook own + flagged Drive file -> ok (no flag gate for anyone now)",
    ownMint.ok === true && !!ownMint.token, JSON.stringify(ownMint));
  const libMint = await mintTokenForBook(env, driveBook, { ip: "10.0.2.14", fp: "abc123" });
  check("4c-i library mint of the same flagged Drive file -> 200",
    libMint.ok === true && !!libMint.token, JSON.stringify(libMint));
}

// ================= 5. mint caps ======================================
console.log("5. Mint caps:");
{
  // Anonymous (no fp): 5/day per IP. The 6th mint -> 429.
  const kv = makeKv();
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  let statuses = [];
  for (let i = 0; i < 6; i++) {
    const r = await call({ lib: "hindawi", id: "13028368", f: "epub" }, env, "10.0.3.1");
    statuses.push(r.status);
  }
  check("5a anonymous: 5 mints ok, 6th -> 429 mint_cap_user",
    JSON.stringify(statuses) === JSON.stringify([200, 200, 200, 200, 200, 429]),
    JSON.stringify(statuses));
  check("5a caps are 5 anonymous / 5 per IP / 5 fingerprinted",
    MINT_CAP_ANONYMOUS === 5 && MINT_CAP_PER_IP === 5 && MINT_CAP_FINGERPRINTED === 5);
}
{
  // Fingerprinted: 5/day per fp (and 5/day per IP — both bind at
  // 6). The 6th mint -> 429.
  const kv = makeKv();
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  let statuses = [];
  for (let i = 0; i < 6; i++) {
    const r = await call({ lib: "hindawi", id: "13028368", f: "epub", fp: "fp_test_user_1" }, env, "10.0.3.2");
    statuses.push(r.status);
  }
  check("5b fingerprinted: 5 mints ok, 6th -> 429",
    statuses.slice(0, 5).every((s) => s === 200) && statuses[5] === 429,
    JSON.stringify(statuses));
}
{
  // A different IP has its own budget (caps are per-IP, not global).
  const kv = makeKv();
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  for (let i = 0; i < 5; i++) {
    await call({ lib: "hindawi", id: "13028368", f: "epub" }, env, "10.0.3.3");
  }
  const other = await call({ lib: "hindawi", id: "13028368", f: "epub" }, env, "10.0.3.4");
  check("5c a different IP still mints after the first IP is capped",
    other.status === 200, "status " + other.status);
}
{
  // makeShortCode: 16 chars, URL-safe alphabet, random.
  const codes = new Set([makeShortCode(), makeShortCode(), makeShortCode()]);
  check("5d short codes are 16 URL-safe chars and differ",
    [...codes].every((c) => /^[A-Za-z0-9]{16}$/.test(c)) && codes.size === 3);
  check("5d unknown short code resolves to null",
    (await resolveShortLink({ RLIBOOK_KV: makeKv() }, "ZZZZZZZZZZZZZZZZ")) === null);
}

// ================= 5e. Owner exemption (2026-12-05) ====================
// The owner's fingerprint (server-side KV registry fp:<fp> -> tg_id
// == RLIBOOK_OWNER_ID) skips all mint counters: 8 mints in a row
// from one IP + one fp all 200, and no dlt: counter is written.
// A fingerprint that resolves to another user, or to nobody, stays
// capped — there is no client-sent isOwner input at all, so nothing
// can be claimed. The hidden gate still refuses the owner.
console.log("5e. Owner exemption:");
const OWNER_5E = 111222333; // local: section 12 defines OWNER_ID/OTHER_FP later
const OTHER_FP_5E = "OTHERFP000000000000002";
const OTHER_ID_5E = 888002;
{
  const OWNER_FP = "OWNERFP000000000000001";
  const kv = makeKv({ ["fp:" + OWNER_FP]: JSON.stringify({ tg_id: OWNER_5E }) });
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY, RLIBOOK_OWNER_ID: String(OWNER_5E) };
  let statuses = [];
  for (let i = 0; i < 8; i++) {
    const r = await call({ lib: "hindawi", id: "13028368", f: "epub", fp: OWNER_FP }, env, "10.0.3.5");
    statuses.push(r.status);
  }
  check("5e owner fp: 8 mints ok, no cap",
    statuses.every((s) => s === 200), JSON.stringify(statuses));
  check("5e owner mints write no dlt: counters",
    [...kv.map.keys()].every((k) => !k.startsWith("dlt:")), [...kv.map.keys()].join(","));
  check("5e isOwnerFingerprint: owner fp -> true",
    (await isOwnerFingerprint(env, OWNER_FP)) === true);
  check("5e isOwnerFingerprint: other fp -> false",
    (await isOwnerFingerprint(env, OTHER_FP_5E)) === false);
  check("5e isOwnerFingerprint: no owner id configured -> false",
    (await isOwnerFingerprint({ RLIBOOK_KV: kv }, OWNER_FP)) === false);
}
{
  // Same shape, but the registry says another user: capped at 5.
  const kv = makeKv({ ["fp:" + OTHER_FP_5E]: JSON.stringify({ tg_id: OTHER_ID_5E }) });
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY, RLIBOOK_OWNER_ID: String(OWNER_5E) };
  let statuses = [];
  for (let i = 0; i < 6; i++) {
    const r = await call({ lib: "hindawi", id: "13028368", f: "epub", fp: OTHER_FP_5E }, env, "10.0.3.6");
    statuses.push(r.status);
  }
  check("5f fp of another user: 5 mints ok, 6th -> 429",
    statuses.slice(0, 5).every((s) => s === 200) && statuses[5] === 429,
    JSON.stringify(statuses));
}
{
  // Forged fp (no KV record at all): capped, not exempt.
  const kv = makeKv();
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY, RLIBOOK_OWNER_ID: String(OWNER_5E) };
  let statuses = [];
  for (let i = 0; i < 6; i++) {
    const r = await call({ lib: "hindawi", id: "13028368", f: "epub", fp: "FORGEDFP00000000000001" }, env, "10.0.3.7");
    statuses.push(r.status);
  }
  check("5f unknown fp: 5 mints ok, 6th -> 429 (no impersonation)",
    statuses.slice(0, 5).every((s) => s === 200) && statuses[5] === 429,
    JSON.stringify(statuses));
}
{
  // Owner + hidden book: the hidden gate still refuses (403).
  const OWNER_FP = "OWNERFP000000000000001";
  const kv = makeKv({
    ["fp:" + OWNER_FP]: JSON.stringify({ tg_id: OWNER_5E }),
    "hidden:kotobkhana:7559": "1",
  });
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY, RLIBOOK_OWNER_ID: String(OWNER_5E) };
  const r = await call({ h: "kotobkhana", p: "7559", f: "epub", fp: OWNER_FP }, env, "10.0.3.8");
  check("5f owner + hidden book -> 403 hidden (gate still applies)",
    r.status === 403 && r.body && r.body.error === "hidden", "status " + r.status);
}

// ================= 6. config / no-KV =================================
console.log("6. Config / no-KV behaviour:");
{
  const noKey = await call({ lib: "tg", h: "kotobkhana", p: "7559", f: "epub" },
    { RLIBOOK_KV: makeKv(), PROXY_BASE_URL: PROXY }, "10.0.4.1");
  check("6a signing key unset -> 503 not_configured",
    noKey.status === 503 && noKey.body.error === "not_configured", JSON.stringify(noKey.body));
  const noProxy = await call({ lib: "tg", h: "kotobkhana", p: "7559", f: "epub" },
    { RLIBOOK_KV: makeKv(), PROXY_SIGNING_KEY: KEY }, "10.0.4.2");
  check("6b proxy base unset + no Bot API path -> 503 proxy_not_configured (Telegram)",
    noProxy.status === 503 && noProxy.body.error === "proxy_not_configured", JSON.stringify(noProxy.body));
  // 2026-12-15: no proxy, but bot token + tgfile2 cache -> mints
  // (bot-dl serves via Bot API; proxy_url null).
  const noProxyCached = await call({ lib: "tg", h: "kotobkhana", p: "7559", f: "epub" },
    { RLIBOOK_KV: makeKv({ "tgfile2:kotobkhana:7559:epub": "FILEID" }),
      PROXY_SIGNING_KEY: KEY, TELEGRAM_BOT_TOKEN: "123:fake" }, "10.0.4.5");
  check("6b2 proxy unset + bot token + cache -> mints, url bot-dl, proxy_url null",
    noProxyCached.status === 200 && noProxyCached.body.url.startsWith("https://rlibook.tech/api/bot-dl?t=v1.")
    && noProxyCached.body.proxy_url === null, JSON.stringify(noProxyCached.body));
  const noProxyNoCache = await call({ lib: "tg", h: "kotobkhana", p: "7559", f: "epub" },
    { RLIBOOK_KV: makeKv(), PROXY_SIGNING_KEY: KEY, TELEGRAM_BOT_TOKEN: "123:fake" }, "10.0.4.6");
  check("6b3 proxy unset + bot token but NO cache -> 503 proxy_not_configured",
    noProxyNoCache.status === 503 && noProxyNoCache.body.error === "proxy_not_configured",
    JSON.stringify(noProxyNoCache.body));
  const opdsNoProxy = await call({ lib: "hindawi", id: "13028368", f: "epub" },
    { RLIBOOK_KV: makeKv(), PROXY_SIGNING_KEY: KEY }, "10.0.4.3");
  check("6c proxy base unset -> OPDS still mints (url null, short present)",
    opdsNoProxy.status === 200 && opdsNoProxy.body.url === null
    && /^\/k\/[A-Za-z0-9]{16}$/.test(opdsNoProxy.body.short || ""),
    JSON.stringify(opdsNoProxy.body));
  const noKv = await call({ lib: "tg", h: "kotobkhana", p: "7559", f: "epub" },
    { PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY }, "10.0.4.4");
  check("6d no KV binding -> mint still succeeds (fail open), short null",
    noKv.status === 200 && noKv.body.ok === true && noKv.body.short === null,
    JSON.stringify(noKv.body));
  const post = await onRequest({
    request: new Request("https://rlibook.tech/api/dl-token?h=a&p=1&f=epub", { method: "POST" }),
    env: { PROXY_SIGNING_KEY: KEY },
  });
  check("6e POST -> 405", post.status === 405, "status " + post.status);
}

// ================= 7. reader tokens ================================
console.log("7. Reader tokens (makeReaderToken / verifyReaderToken):");
{
  const NOW = Math.floor(Date.now() / 1000);
  const book = { kind: "opds", lib: "hindawi", id: "13028368", fmt: "epub" };
  const tok = await makeReaderToken(KEY, "hindawi", "13028368", "epub", 3600, NOW);
  check("7a shape v1.<payload>.<sig>, ttl constant is 3600",
    tok.startsWith("v1.") && tok.split(".").length === 3 && READER_TOKEN_TTL_SECONDS === 3600, tok.slice(0, 20));
  check("7a fresh token verifies for its book",
    (await verifyReaderToken(KEY, tok, book, NOW)) === true);
  check("7a token does not verify for another book",
    (await verifyReaderToken(KEY, tok, { kind: "opds", lib: "hindawi", id: "99999999", fmt: "epub" }, NOW)) === false);
  check("7a token does not verify for another format",
    (await verifyReaderToken(KEY, tok, { kind: "opds", lib: "hindawi", id: "13028368", fmt: "pdf" }, NOW)) === false);
  check("7a token does not verify after expiry",
    (await verifyReaderToken(KEY, tok, book, NOW + 3601)) === false);
  check("7a token does not verify with another key",
    (await verifyReaderToken("other-key-0123456789abcdef01234567", tok, book, NOW)) === false);
  check("7a token does not verify with no key",
    (await verifyReaderToken("", tok, book, NOW)) === false);
  check("7a garbage / null / wrong-shape tokens are false, never a throw",
    (await verifyReaderToken(KEY, "garbage", book, NOW)) === false
    && (await verifyReaderToken(KEY, null, book, NOW)) === false
    && (await verifyReaderToken(KEY, "v1.aaa", book, NOW)) === false);
  const tgTok = await makeReaderToken(KEY, "kotobkhana", 7559, "pdf", 3600, NOW);
  check("7b Telegram token verifies for its book (numeric post id)",
    (await verifyReaderToken(KEY, tgTok, { kind: "tg", handle: "kotobkhana", postId: 7559, fmt: "pdf" }, NOW)) === true);
  const dlTok = await makeToken(KEY, "hindawi", "13028368", "epub", 600, NOW);
  check("7c a download token is NOT a reader token (no k:read)",
    (await verifyReaderToken(KEY, dlTok, book, NOW)) === false);
  check("7c a reader token is not a download token shape (payload has k:read)",
    JSON.parse(Buffer.from(tok.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf-8")).k === "read");
}

// ================= 8. single-use short links ========================
console.log("8. Single-use short links (resolveAndConsumeShortLink):");
{
  const NOW = Math.floor(Date.now() / 1000);
  const kv = makeKv();
  const env = { RLIBOOK_KV: kv };
  const code = "Ab3dEf9hJk2mNn4p";
  const target = PROXY + "/dl?h=kotobkhana&p=7559&f=epub&t=v1.abc.def";
  await storeShortLink(env, code, target, NOW + 600);
  const first = await resolveAndConsumeShortLink(env, code);
  check("8a first resolve returns the target",
    first !== null && first.url === target, JSON.stringify(first));
  check("8b entry deleted from KV after first resolve",
    !kv.map.has("k:" + code));
  const replay = await resolveAndConsumeShortLink(env, code);
  check("8c replay -> null (single-use)", replay === null);
  check("8d read-only resolveShortLink still sees nothing after consume",
    (await resolveShortLink(env, code)) === null);
  const unknown = await resolveAndConsumeShortLink(env, "ZZZZZZZZZZZZZZZZ");
  check("8e unknown code -> null", unknown === null);
  // Expired entry is null AND is not deleted by the consume path
  // (nothing to consume — resolveShortLink already rejects it).
  kv.map.set("k:ExpiredCode123456",
    JSON.stringify({ v: 1, url: target, exp: NOW - 10 }));
  const expired = await resolveAndConsumeShortLink(env, "ExpiredCode123456");
  check("8f expired entry -> null", expired === null);
  // Malformed entry (no url) -> null.
  kv.map.set("k:BadEntry12345678", JSON.stringify({ v: 1, exp: NOW + 600 }));
  const bad = await resolveAndConsumeShortLink(env, "BadEntry12345678");
  check("8g malformed entry -> null", bad === null);
  // No KV binding -> null.
  const noKv = await resolveAndConsumeShortLink({}, code);
  check("8h no KV binding -> null", noKv === null);
}

// ================= 9. Personal books (own) ==========================
console.log("9. Personal books (own flag + isPersonalBook):");
{
  const now = Math.floor(Date.now() / 1000);
  const ownTok = await makeReaderToken(KEY, "kotobkhana", 7559, "epub",
    READER_TOKEN_TTL_SECONDS, now, true);
  const ownPayload = verifyHmac(ownTok, KEY);
  check("9a own reader token carries payload o:1",
    ownPayload !== null && ownPayload.o === 1, JSON.stringify(ownPayload));
  const libTok = await makeReaderToken(KEY, "kotobkhana", 7559, "epub",
    READER_TOKEN_TTL_SECONDS, now);
  const libPayload = verifyHmac(libTok, KEY);
  check("9b library reader token carries no o field",
    libPayload !== null && !("o" in libPayload), JSON.stringify(libPayload));
  check("9c readerTokenOwn(own token) -> true",
    (await readerTokenOwn(KEY, ownTok)) === true);
  check("9d readerTokenOwn(library token) -> false",
    (await readerTokenOwn(KEY, libTok)) === false);
  const tampered = ownTok.slice(0, -2) + "xx";
  check("9e readerTokenOwn(tampered token) -> false",
    (await readerTokenOwn(KEY, tampered)) === false);
  const expired = await makeReaderToken(KEY, "kotobkhana", 7559, "epub",
    READER_TOKEN_TTL_SECONDS, now - 4000, true);
  check("9e2 readerTokenOwn(expired token) -> false",
    (await readerTokenOwn(KEY, expired)) === false);
}
{
  // fp:abc123 -> { tg_id: 777 }; priv:777 lists the user's books.
  const kv = makeKv({
    "fp:abc123": JSON.stringify({ tg_id: 777, created_at: "2026-11-01T00:00:00Z" }),
    "priv:777": JSON.stringify([
      { title: "My Book", author: "Me", source: "upload", added_at: "2026-11-01T00:00:00Z" },
      { title: "Another Title", author: "X", source: "upload", added_at: "2026-11-02T00:00:00Z" },
    ]),
  });
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  check("9f isPersonalBook: fp + exact title -> true",
    (await isPersonalBook(env, "abc123", "My Book")) === true);
  check("9g isPersonalBook: fp + other title -> false",
    (await isPersonalBook(env, "abc123", "Not Mine")) === false);
  check("9h isPersonalBook: unknown fp -> false",
    (await isPersonalBook(env, "nope", "My Book")) === false);
  check("9i isPersonalBook: title match is case-insensitive + trimmed",
    (await isPersonalBook(env, "abc123", "  my book ")) === true);
  check("9j isPersonalBook: no KV binding -> false",
    (await isPersonalBook({ PROXY_SIGNING_KEY: KEY }, "abc123", "My Book")) === false);
  check("9j2 isPersonalBook: empty fp/title -> false",
    (await isPersonalBook(env, "", "My Book")) === false
    && (await isPersonalBook(env, "abc123", "")) === false);
}
{
  const book = { kind: "tg", handle: "kotobkhana", postId: 7559, fmt: "epub" };
  const kv = makeKv({
    "flag:kotobkhana:7559": "1",
    "fp:abc123": JSON.stringify({ tg_id: 777 }),
    "priv:777": JSON.stringify([{ title: "My Book", source: "upload", added_at: "2026-11-01" }]),
  });
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  const ownMint = await mintTokenForBook(env, book, { ip: "10.9.0.1", fp: "abc123", own: true });
  check("9k mintTokenForBook own + flagged book -> ok (no flag gate for anyone now)",
    ownMint.ok === true && !!ownMint.token, JSON.stringify(ownMint));
  const counted = [...kv.map.keys()].some((k) => k.startsWith("dlt:"));
  check("9l own mint burns no quota (no dlt:* counter)",
    counted === false, [...kv.map.keys()].join(","));
  const libMint = await mintTokenForBook(env, book, { ip: "10.9.0.2", fp: "abc123" });
  check("9m library mint of the same flagged book -> 200 (badge only)",
    libMint.ok === true && !!libMint.token, JSON.stringify(libMint));
}
{
  const book = { kind: "tg", handle: "kotobkhana", postId: 7559, fmt: "epub" };
  const kv = makeKv({
    "hidden:kotobkhana:7559": "owner",
    "fp:abc123": JSON.stringify({ tg_id: 777 }),
    "priv:777": JSON.stringify([{ title: "My Book", source: "upload", added_at: "2026-11-01" }]),
  });
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  const ownHidden = await mintTokenForBook(env, book, { ip: "10.9.0.3", fp: "abc123", own: true });
  check("9m2 mintTokenForBook own + HIDDEN book -> 403 hidden (hide wins)",
    ownHidden.ok === false && ownHidden.error === "hidden", JSON.stringify(ownHidden));
}
{
  // End-to-end through onRequest: fp+t proves the book is the
  // caller's own upload (cap exemption); a title that does not
  // match the private feed mints as a normal library book instead
  // (the flag never refuses — flag policy 2026-12-01).
  const kv = makeKv({
    "flag:kotobkhana:7559": "1",
    "fp:abc123": JSON.stringify({ tg_id: 777 }),
    "priv:777": JSON.stringify([{ title: "My Book", source: "upload", added_at: "2026-11-01" }]),
  });
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  const own = await call({ h: "kotobkhana", p: "7559", f: "epub", fp: "abc123", t: "My Book" },
    env, "10.9.1.1");
  check("9n GET with fp+t (own, flagged book) -> 200",
    own.status === 200 && own.body && own.body.ok === true, "status " + own.status);
  const wrong = await call({ h: "kotobkhana", p: "7559", f: "epub", fp: "abc123", t: "Not Mine" },
    env, "10.9.1.2");
  check("9o GET with fp + wrong title -> 200 library mint (claim alone is not proof of own)",
    wrong.status === 200 && wrong.body && wrong.body.ok === true,
    "status " + wrong.status);
}

// ================= 10. Service-key exemption (E_LIMIT Option A) ======
// A request with the right Bearer key skips the per-IP counter;
// the per-fingerprint cap still binds; wrong key / unset secret
// fall through to the normal path; the hidden gate still refuses.
console.log("10. Service-key exemption (E_LIMIT Option A):");
{
  // timingSafeEqual units.
  check("10a timingSafeEqual: equal strings -> true",
    timingSafeEqual("abc123", "abc123") === true);
  check("10a timingSafeEqual: different strings -> false",
    timingSafeEqual("abc123", "abc124") === false);
  check("10a timingSafeEqual: different lengths -> false",
    timingSafeEqual("abc", "abcd") === false);
  check("10a timingSafeEqual: non-strings -> false",
    timingSafeEqual(null, "abc") === false && timingSafeEqual("abc", undefined) === false);
  // isServiceKeyRequest units (a Request with headers only).
  const req = (auth) => new Request("https://rlibook.tech/api/dl-token",
    { headers: auth ? { Authorization: auth } : {} });
  check("10b isServiceKeyRequest: right key -> true",
    isServiceKeyRequest(req("Bearer " + SVC_KEY), { DL_TOKEN_SERVICE_KEY: SVC_KEY }) === true);
  check("10b isServiceKeyRequest: wrong key -> false",
    isServiceKeyRequest(req("Bearer wrong-key"), { DL_TOKEN_SERVICE_KEY: SVC_KEY }) === false);
  check("10b isServiceKeyRequest: no header -> false",
    isServiceKeyRequest(req(null), { DL_TOKEN_SERVICE_KEY: SVC_KEY }) === false);
  check("10b isServiceKeyRequest: secret unset -> false (fail closed)",
    isServiceKeyRequest(req("Bearer " + SVC_KEY), {}) === false);
  check("10b isServiceKeyRequest: non-Bearer scheme -> false",
    isServiceKeyRequest(req("Basic " + SVC_KEY), { DL_TOKEN_SERVICE_KEY: SVC_KEY }) === false);
}
{
  // One fp, one IP, service key: 5 mints ok, 6th -> 429
  // mint_cap_user (the fp cap still binds).
  const kv = makeKv();
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY, DL_TOKEN_SERVICE_KEY: SVC_KEY };
  let statuses = [];
  let errors = [];
  for (let i = 0; i < 6; i++) {
    const r = await call({ lib: "hindawi", id: "13028368", f: "epub", fp: "fp_svc_user_1" }, env, "10.0.5.1", svcAuth);
    statuses.push(r.status);
    errors.push(r.body && r.body.error);
  }
  check("10c service key: 5 fingerprinted mints ok, 6th -> 429 mint_cap_user (fp cap still enforced)",
    JSON.stringify(statuses) === JSON.stringify([200, 200, 200, 200, 200, 429]) && errors[5] === "mint_cap_user",
    JSON.stringify({ statuses, errors }));
  check("10c service mints wrote NO per-IP counter for that IP",
    ![...kv.map.keys()].some((k) => k.startsWith("dlt:ip:10.0.5.1")),
    [...kv.map.keys()].join(","));
  check("10c service mints WERE counted in the svc observability counter (6 attempts incl. the fp-refused one)",
    Number(kv.map.get("dlt:svc:" + new Date().toISOString().slice(0, 10)) || "0") === 6,
    [...kv.map.keys()].join(","));
  // A DIFFERENT fp from the SAME IP still mints (the IP counter
  // never bound) — this is the whole point of Option A.
  const other = await call({ lib: "hindawi", id: "13028368", f: "epub", fp: "fp_svc_user_2" }, env, "10.0.5.1", svcAuth);
  check("10d service key: a second fp from the same IP still mints after the first spent its 5",
    other.status === 200 && other.body.ok === true, "status " + other.status);
}
{
  // Anonymous service mint (no fp): still capped at 5/day via the
  // anon counter — the exemption never means unbounded.
  const kv = makeKv();
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY, DL_TOKEN_SERVICE_KEY: SVC_KEY };
  let statuses = [];
  for (let i = 0; i < 6; i++) {
    const r = await call({ lib: "hindawi", id: "13028368", f: "epub" }, env, "10.0.5.2", svcAuth);
    statuses.push(r.status);
  }
  check("10e anonymous service mint: 5 ok, 6th -> 429 (anon cap still binds)",
    JSON.stringify(statuses) === JSON.stringify([200, 200, 200, 200, 200, 429]),
    JSON.stringify(statuses));
  check("10e anonymous service mints wrote NO per-IP counter",
    ![...kv.map.keys()].some((k) => k.startsWith("dlt:ip:")),
    [...kv.map.keys()].join(","));
}
{
  // WRONG key: the normal IP-counted path runs (fail closed).
  const kv = makeKv();
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY, DL_TOKEN_SERVICE_KEY: SVC_KEY };
  let statuses = [];
  let errors = [];
  for (let i = 0; i < 6; i++) {
    const r = await call({ lib: "hindawi", id: "13028368", f: "epub", fp: "fp_wrong_key_1" }, env, "10.0.5.3", { Authorization: "Bearer wrong-key" });
    statuses.push(r.status);
    errors.push(r.body && r.body.error);
  }
  check("10f wrong key: 5 mints ok, 6th -> 429 mint_cap_ip (normal path, IP counter binds first)",
    JSON.stringify(statuses) === JSON.stringify([200, 200, 200, 200, 200, 429]) && errors[5] === "mint_cap_ip",
    JSON.stringify({ statuses, errors }));
  check("10f wrong-key mints wrote NO svc counter (no exemption happened)",
    ![...kv.map.keys()].some((k) => k.startsWith("dlt:svc:")),
    [...kv.map.keys()].join(","));
}
{
  // Secret UNSET on the website: a Bearer header is ignored, the
  // normal path runs (the website code alone is safe to ship).
  const kv = makeKv();
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  let statuses = [];
  for (let i = 0; i < 6; i++) {
    const r = await call({ lib: "hindawi", id: "13028368", f: "epub", fp: "fp_no_secret_1" }, env, "10.0.5.4", svcAuth);
    statuses.push(r.status);
  }
  check("10g secret unset: Bearer header ignored, 5 ok then 429 (normal path)",
    JSON.stringify(statuses) === JSON.stringify([200, 200, 200, 200, 200, 429]),
    JSON.stringify(statuses));
}
{
  // A flagged book + service key mints normally (no flag gate);
  // the hidden gate still refuses service-key mints, and the
  // refusal burns no quota (no new dlt:* counter from it).
  const kv = makeKv({ "flag:kotobkhana:7559": "1", "hidden:kotobkhana:7558": "owner" });
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY, DL_TOKEN_SERVICE_KEY: SVC_KEY };
  const flagged = await call({ lib: "tg", h: "kotobkhana", p: "7559", f: "epub", fp: "fp_svc_flag_1" }, env, "10.0.5.5", svcAuth);
  check("10h flagged book + service key -> 200",
    flagged.status === 200 && flagged.body.ok === true, "status " + flagged.status);
  const dltBefore = [...kv.map.keys()].filter((k) => k.startsWith("dlt:")).sort().join(",");
  const hidden = await call({ lib: "tg", h: "kotobkhana", p: "7558", f: "epub", fp: "fp_svc_flag_1" }, env, "10.0.5.5", svcAuth);
  check("10h hidden book + service key -> 403 hidden (gate untouched)",
    hidden.status === 403 && hidden.body.error === "hidden", "status " + hidden.status);
  check("10h refused hidden service mint burned no quota (no new dlt:* counter)",
    [...kv.map.keys()].filter((k) => k.startsWith("dlt:")).sort().join(",") === dltBefore,
    [...kv.map.keys()].join(","));
}

// ================= 12. Drive visibility gate (mint side) =========
// Mock D1: books {url: source}, registry {folderId: {visibility,
// submitter_tg_id}}. Same shape as send-to-kindle.test.mjs §48.
function makeDb({ books = {}, registry = {}, throwOn = false } = {}) {
  return {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() {
              if (throwOn) throw new Error("d1 down");
              if (String(sql).includes("FROM books")) {
                const source = books[args[0]];
                return source ? { source } : null;
              }
              if (String(sql).includes("FROM drive_libraries")) {
                return registry[args[0]] || null;
              }
              return null;
            },
          };
        },
      };
    },
  };
}

const PRIV_FOLDER = "PRIVFOLDER1234567890";
const PRIV_FILE = "1PRIVFILE1234567890AB";
const PRIV_URL = driveFileUrl(PRIV_FILE);
// Fingerprints are 22 chars (drive-libraries.js FP_RE) —
// viewerTgIdFromFp rejects anything else as an unknown viewer.
const SUB_FP = "SUBMITTERFP00000000001";
const OTHER_FP = "OTHERUSERFP00000000002";
const OWNER_FP = "OWNERUSERFP00000000003";
const SUB_ID = 777001;
const OTHER_ID = 888002;
const OWNER_ID = 111222333;

function privDb(visibility = "private", submitter = SUB_ID) {
  return makeDb({
    books: { [PRIV_URL]: "drive:" + PRIV_FOLDER },
    registry: { [PRIV_FOLDER]: { visibility, submitter_tg_id: submitter } },
  });
}

function privKv(fp, tgId) {
  return makeKv({ ["fp:" + fp]: JSON.stringify({ tg_id: tgId }) });
}

console.log("12. Drive visibility gate (mint side):");
{
  // Units: viewerTgIdFromFp mirrors drive-libraries.js
  // verifyFingerprint (22-char fp, kv fp: -> { tg_id }, null on
  // anything missing / malformed / erroring, never a throw).
  const kv = privKv(SUB_FP, SUB_ID);
  check("12a viewerTgIdFromFp: valid fp -> tg id",
    (await viewerTgIdFromFp({ RLIBOOK_KV: kv }, SUB_FP)) === SUB_ID);
  check("12a viewerTgIdFromFp: unknown fp -> null",
    (await viewerTgIdFromFp({ RLIBOOK_KV: kv }, OTHER_FP)) === null);
  check("12a viewerTgIdFromFp: short fp (fails FP_RE) -> null",
    (await viewerTgIdFromFp({ RLIBOOK_KV: kv }, "abc123")) === null);
  check("12a viewerTgIdFromFp: no KV -> null",
    (await viewerTgIdFromFp({}, SUB_FP)) === null);
  const badKv = makeKv({ ["fp:" + SUB_FP]: "{not json" });
  check("12a viewerTgIdFromFp: malformed fp record -> null",
    (await viewerTgIdFromFp({ RLIBOOK_KV: badKv }, SUB_FP)) === null);
  const noIdKv = makeKv({ ["fp:" + SUB_FP]: JSON.stringify({ tg_id: "nope" }) });
  check("12a viewerTgIdFromFp: non-numeric tg_id -> null",
    (await viewerTgIdFromFp({ RLIBOOK_KV: noIdKv }, SUB_FP)) === null);

  // onRequest matrix (lib=drive, EPUB, unless noted).
  async function mintDrive({ db, kv, fp, ownerId, lib = "drive", id = PRIV_FILE,
    ip = "10.0.6.1", svc = false } = {}) {
    const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
    if (db !== undefined) env.TG_D1 = db;
    if (ownerId !== undefined) env.RLIBOOK_OWNER_ID = String(ownerId);
    if (svc) env.DL_TOKEN_SERVICE_KEY = SVC_KEY;
    const params = { lib, id, f: "epub" };
    if (fp !== undefined) params.fp = fp;
    const r = await call(params, env, ip, svc ? svcAuth : {});
    return { ...r, kv };
  }

  let r = await mintDrive({ db: privDb(), kv: privKv(OTHER_FP, OTHER_ID), fp: OTHER_FP });
  check("12b private + non-submitter fp -> 403 private_library, no token",
    r.status === 403 && r.body && r.body.error === "private_library" && !r.body.token,
    "status " + r.status + " " + JSON.stringify(r.body));
  check("12b private + non-submitter -> no short link either",
    r.body && !r.body.short);
  r = await mintDrive({ db: privDb(), kv: privKv(SUB_FP, SUB_ID) });
  check("12c private + no fp (anonymous) -> 403 private_library",
    r.status === 403 && r.body && r.body.error === "private_library",
    "status " + r.status);
  r = await mintDrive({ db: privDb(), kv: privKv(SUB_FP, SUB_ID), fp: SUB_FP });
  check("12d private + submitter fp -> 200 mints",
    r.status === 200 && r.body && r.body.ok === true, "status " + r.status);
  check("12d submitter token verifies (h=drive, p=file id)",
    r.body.token && (verifyHmac(r.body.token, KEY) || {}).p === PRIV_FILE);
  check("12d submitter short link resolves to the Drive uc URL",
    (await resolveShortLink({ RLIBOOK_KV: r.kv }, r.body.short.slice(3)))?.url
      === "https://drive.google.com/uc?id=" + PRIV_FILE + "&export=download");
  r = await mintDrive({ db: privDb(), kv: privKv(OWNER_FP, OWNER_ID), fp: OWNER_FP, ownerId: OWNER_ID });
  check("12e private + owner (not submitter) -> 403 private_library (submitter-only, D's rule)",
    r.status === 403 && r.body && r.body.error === "private_library",
    "status " + r.status);
  r = await mintDrive({ db: privDb("pending_public"), kv: privKv(OWNER_FP, OWNER_ID), fp: OWNER_FP, ownerId: OWNER_ID });
  check("12f pending_public + owner -> 200 mints",
    r.status === 200 && r.body && r.body.ok === true, "status " + r.status);
  r = await mintDrive({ db: privDb("pending_public"), kv: privKv(SUB_FP, SUB_ID), fp: SUB_FP, ownerId: OWNER_ID });
  check("12f pending_public + submitter -> 200 mints",
    r.status === 200 && r.body && r.body.ok === true, "status " + r.status);
  r = await mintDrive({ db: privDb("pending_public"), kv: privKv(OTHER_FP, OTHER_ID), fp: OTHER_FP, ownerId: OWNER_ID });
  check("12f pending_public + other -> 403 private_library",
    r.status === 403 && r.body && r.body.error === "private_library",
    "status " + r.status);
  r = await mintDrive({ db: privDb("public"), kv: privKv(OTHER_FP, OTHER_ID), fp: OTHER_FP });
  check("12g public + other user -> 200 mints",
    r.status === 200 && r.body && r.body.ok === true, "status " + r.status);
  r = await mintDrive({ db: makeDb({ books: { [PRIV_URL]: "drive:" + PRIV_FOLDER }, registry: {} }),
    kv: privKv(OTHER_FP, OTHER_ID), fp: OTHER_FP });
  check("12h legacy (no registry row) + other user -> 200 mints",
    r.status === 200 && r.body && r.body.ok === true, "status " + r.status);
  r = await mintDrive({ db: privDb(), kv: privKv(OTHER_FP, OTHER_ID), fp: OTHER_FP, id: "1NOTINDEXED123456789" });
  check("12i unindexed file id + other user -> 200 (fail open, D's rule)",
    r.status === 200 && r.body && r.body.ok === true, "status " + r.status);
  r = await mintDrive({ kv: privKv(OTHER_FP, OTHER_ID), fp: OTHER_FP });
  check("12j no TG_D1 binding + other user -> 200 (fail open)",
    r.status === 200 && r.body && r.body.ok === true, "status " + r.status);
  r = await mintDrive({ db: makeDb({ throwOn: true }), kv: privKv(OTHER_FP, OTHER_ID), fp: OTHER_FP });
  check("12k D1 error + other user -> 200 (fail open, documented)",
    r.status === 200 && r.body && r.body.ok === true, "status " + r.status);

  // A refused mint burns no quota: the same IP + fp still has its
  // full 5/day afterwards (5 Hindawi mints ok, 6th -> 429).
  {
    const kvQ = privKv(OTHER_FP, OTHER_ID);
    const refused = await mintDrive({ db: privDb(), kv: kvQ, fp: OTHER_FP, ip: "10.0.6.9" });
    check("12l setup: private + other -> 403",
      refused.status === 403 && refused.body.error === "private_library");
    check("12l refused mint wrote NO dlt:* counter",
      ![...kvQ.map.keys()].some((k) => k.startsWith("dlt:")),
      [...kvQ.map.keys()].join(","));
    let allOk = true;
    for (let i = 0; i < 5; i++) {
      const m = await call({ lib: "hindawi", id: "13028368", f: "epub", fp: OTHER_FP },
        { RLIBOOK_KV: kvQ, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY }, "10.0.6.9");
      if (m.status !== 200) allOk = false;
    }
    check("12l after refusal: 5 mints from the same IP + fp still succeed", allOk);
    const sixth = await call({ lib: "hindawi", id: "13028368", f: "epub", fp: OTHER_FP },
      { RLIBOOK_KV: kvQ, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY }, "10.0.6.9");
    check("12l 6th mint after refusal -> 429 (the refusal took no count)",
      sixth.status === 429, "status " + sixth.status);
  }

  r = await mintDrive({ db: privDb(), kv: privKv(OTHER_FP, OTHER_ID), fp: OTHER_FP, svc: true });
  check("12m service key does NOT bypass the visibility gate -> 403 private_library",
    r.status === 403 && r.body && r.body.error === "private_library",
    "status " + r.status);
  // The gate engages for every drive-kind lib, not just lib=drive:
  // the same private file under khazendar is refused to others.
  r = await mintDrive({ db: privDb(), kv: privKv(OTHER_FP, OTHER_ID), fp: OTHER_FP, lib: "khazendar", ip: "10.0.6.2" });
  check("12n khazendar (drive-kind) private file + other -> 403 private_library",
    r.status === 403 && r.body && r.body.error === "private_library",
    "status " + r.status);
  r = await mintDrive({ db: privDb(), kv: privKv(SUB_FP, SUB_ID), fp: SUB_FP, lib: "khazendar", ip: "10.0.6.3" });
  check("12n khazendar private file + submitter -> 200 mints",
    r.status === 200 && r.body && r.body.ok === true, "status " + r.status);

  // Direct mintTokenForBook: the refusal is { ok:false, 403,
  // private_library } — the shape /kindle/get surfaces as-is.
  const direct = await mintTokenForBook(
    { RLIBOOK_KV: privKv(OTHER_FP, OTHER_ID), PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY, TG_D1: privDb(), RLIBOOK_OWNER_ID: String(OWNER_ID) },
    { kind: "opds", lib: "drive", id: PRIV_FILE, fmt: "epub" },
    { ip: "10.0.6.4", fp: OTHER_FP });
  check("12o mintTokenForBook direct: private + other -> 403 private_library",
    direct.ok === false && direct.status === 403 && direct.error === "private_library",
    JSON.stringify(direct));
}

// ================= 13. Compression: short-link DPI + download-token verify
console.log("13. Compression (Item 1): short-link dpi + verifyDownloadToken:");
{
  const NOW = Math.floor(Date.now() / 1000);
  const kv = makeKv();
  const env = { RLIBOOK_KV: kv, PROXY_SIGNING_KEY: KEY, PROXY_BASE_URL: PROXY };
  const book = { kind: "tg", handle: "kotobkhana", postId: 7559, fmt: "epub" };
  const mint = await mintTokenForBook(env, book, { ip: "10.13.0.1", fp: "" });
  check("13a mint ok", mint.ok === true, JSON.stringify(mint));
  const short = await issueShortLink(env, book, mint, { dpi: 150, filename: "My_Book_RliBook_tg.epub" });
  check("13b dpi short link issued (/k/<16>)",
    typeof short === "string" && /^\/k\/[A-Za-z0-9]{16}$/.test(short), short);
  const code = short.slice(3);
  const entry = await resolveShortLink(env, code);
  check("13c entry stores dpi + fmt + filename",
    entry !== null && entry.dpi === 150 && entry.fmt === "epub"
    && entry.fn === "My_Book_RliBook_tg.epub" && entry.url === mint.url,
    JSON.stringify(entry));
  // "orig" stores nothing — today's behaviour exactly.
  const mint2 = await mintTokenForBook(env, book, { ip: "10.13.0.2", fp: "" });
  const short2 = await issueShortLink(env, book, mint2, {});
  const entry2 = await resolveShortLink(env, short2.slice(3));
  check("13d no dpi -> entry has no dpi field",
    entry2 !== null && entry2.dpi === undefined && entry2.fmt === "epub",
    JSON.stringify(entry2));
  // A dpi for a non-compressible format is dropped, not stored.
  const mobiBook = { kind: "tg", handle: "kotobkhana", postId: 7559, fmt: "mobi" };
  const mint3 = await mintTokenForBook(env, mobiBook, { ip: "10.13.0.3", fp: "" });
  const short3 = await issueShortLink(env, mobiBook, mint3, { dpi: 150 });
  const entry3 = await resolveShortLink(env, short3.slice(3));
  check("13e dpi for MOBI is dropped (not stored)",
    entry3 !== null && entry3.dpi === undefined, JSON.stringify(entry3));
  // An invalid dpi value is dropped, not stored.
  const mint4 = await mintTokenForBook(env, book, { ip: "10.13.0.4", fp: "" });
  const short4 = await issueShortLink(env, book, mint4, { dpi: 999 });
  const entry4 = await resolveShortLink(env, short4.slice(3));
  check("13f invalid dpi (999) is dropped",
    entry4 !== null && entry4.dpi === undefined, JSON.stringify(entry4));

  // verifyDownloadToken: the blob-path verifier.
  const tok = await makeToken(KEY, "kotobkhana", 7559, "epub", 600, NOW);
  const id = await verifyDownloadToken(KEY, tok, NOW);
  check("13g download token verifies to its identity",
    id !== null && id.handle === "kotobkhana" && id.postId === 7559 && id.fmt === "epub",
    JSON.stringify(id));
  check("13h a token for another post verifies to THAT post (the identity comes from the token)",
    (await verifyDownloadToken(KEY, await makeToken(KEY, "kotobkhana", 1, "epub", 600, NOW), NOW)).postId === 1);
  const readerTok = await makeReaderToken(KEY, "kotobkhana", 7559, "epub", 3600, NOW);
  check("13i a READER token never verifies as a download token",
    (await verifyDownloadToken(KEY, readerTok, NOW)) === null);
  const expired = await makeToken(KEY, "kotobkhana", 7559, "epub", 60, NOW - 120);
  check("13j expired token -> null",
    (await verifyDownloadToken(KEY, expired, NOW)) === null);
  check("13k tampered / garbage / no key -> null, never a throw",
    (await verifyDownloadToken(KEY, tok.slice(0, -2) + "xx", NOW)) === null
    && (await verifyDownloadToken(KEY, "garbage", NOW)) === null
    && (await verifyDownloadToken("", tok, NOW)) === null);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
