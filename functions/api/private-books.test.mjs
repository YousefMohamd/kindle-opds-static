// Tests for the email-sync private-books helpers
// (functions/api/private-books.js).
// Standalone Node script — run from the repo root:
//   node functions/api/private-books.test.mjs
//
// Covers:
//   1. buildPrivateBookRecord keys (tg / drive / hindawi / doab /
//      title fallback) — same scheme as the bot (src/emailed-book.ts)
//   2. recordPrivateBook idempotency (key + legacy title fallback),
//      corrupt existing JSON, throwing KV -> false, never throws
//   3. privateDownloadUrl: Drive uc link + flagged Drive -> null;
//      Telegram book -> signed proxy URL (v1 token shape), flagged /
//      hidden / proxy-unconfigured -> null; Hindawi/DOAB -> direct
//      URL; no identity -> null; bad handle -> null
// No network, no production KV, no deploy. Exit 0 = all pass.

import {
  buildPrivateBookRecord,
  mimeForPrivateFormat,
  privateBookHasDownloadIdentity,
  privateBookKey,
  privateDownloadUrl,
  privateDownloadUrls,
  recordPrivateBook,
  parseSizeBytes,
  shouldAskCompression,
  converterConfigured,
  compressionLinkTitle,
  compressedBlobUrl,
  COMPRESSION_MIN_BYTES,
  makePrivateDlToken,
  verifyPrivateDlToken,
  privateBookRef,
  privateBookIdentity,
} from "./private-books.js";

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
    async get(key) {
      const v = map.get(key);
      return v === undefined ? null : v;
    },
    async put(key, value) { map.set(key, String(value)); },
    async delete(key) { map.delete(key); },
  };
}

const PROXY_BASE = "https://proxy.example.test";
const PROXY_KEY = "test_signing_key_0123456789abcdef";

// --- 1. record keys ------------------------------------------------------
{
  check("1 tg key",
    privateBookKey({ tgHandle: "KindleBooks", tgPost: "12345", format: "epub" })
    === "tg:KindleBooks:12345:epub");
  check("1 tg key: format is part of the key",
    privateBookKey({ tgHandle: "KindleBooks", tgPost: "12345", format: "pdf" })
    === "tg:KindleBooks:12345:pdf");
  check("1 drive key",
    privateBookKey({ driveId: "DRIVEFILEID1234567890", format: "pdf" })
    === "drive:DRIVEFILEID1234567890:pdf");
  check("1 hindawi key",
    privateBookKey({ lib: "hindawi", id: "13028368", format: "epub" })
    === "opds:hindawi:13028368:epub");
  check("1 doab key is slugged, not the raw URL",
    privateBookKey({ lib: "doab", id: "https://library.oapen.org/x.epub", format: "epub" })
    === "opds:doab:https-library-oapen-org-x-epub:epub");
  check("1 title fallback key",
    privateBookKey({ title: "Multi Format Book", source: "خازندار", format: "epub" })
    === "title:خازندار:multi-format-book:epub");

  const tg = buildPrivateBookRecord({
    title: "Dune 2021",
    author: "Frank Herbert",
    source: "Telegram",
    kind: "tg",
    ext: "epub",
    url: "https://t.me/KindleBooks/12345",
    fileName: "Dune_2021.epub",
    tgHandle: "KindleBooks",
    tgPostId: "12345",
    format: "epub",
  });
  check("1 tg record: key + identity fields",
    tg.key === "tg:KindleBooks:12345:epub"
    && tg.tg_handle === "KindleBooks" && tg.tg_post === "12345"
    && tg.format === "epub" && tg.file_name === "Dune_2021.epub");
  check("1 tg record: added_at stamped", typeof tg.added_at === "string" && tg.added_at.length > 10);
  check("1 record: empty title falls back to Book",
    buildPrivateBookRecord({}).title === "Book");
  check("1 mime map", mimeForPrivateFormat("pdf") === "application/pdf"
    && mimeForPrivateFormat("EPUB") === "application/epub+zip"
    && mimeForPrivateFormat("weird") === "application/octet-stream");
  check("1 identity predicate",
    privateBookHasDownloadIdentity({ tg_handle: "a", tg_post: "1" }) === true
    && privateBookHasDownloadIdentity({ drive_id: "x" }) === true
    && privateBookHasDownloadIdentity({ lib: "hindawi", id: "1" }) === true
    && privateBookHasDownloadIdentity({ title: "x" }) === false);
}

// --- 2. idempotent record -------------------------------------------------
{
  const kv = makeKv();
  const rec = buildPrivateBookRecord({
    title: "Dune 2021", author: "Frank Herbert", source: "Telegram",
    kind: "tg", ext: "epub", tgHandle: "KindleBooks", tgPostId: "12345", format: "epub",
  });
  check("2 first record: added", (await recordPrivateBook(kv, 111, rec)) === true);
  check("2 same record again: skipped",
    (await recordPrivateBook(kv, 111, rec)) === false);
  const stored = JSON.parse(kv.map.get("priv:111"));
  check("2 stored once", stored.length === 1 && stored[0].key === "tg:KindleBooks:12345:epub");
  // A different format is a different emailed file: it adds.
  const pdf = buildPrivateBookRecord({
    title: "Dune 2021", author: "Frank Herbert", source: "Telegram",
    kind: "tg", ext: "pdf", tgHandle: "KindleBooks", tgPostId: "12345", format: "pdf",
  });
  check("2 other format: added", (await recordPrivateBook(kv, 111, pdf)) === true);
  check("2 stored twice now", JSON.parse(kv.map.get("priv:111")).length === 2);
  // Legacy record without a key dedupes on title+author+source.
  const kv2 = makeKv({
    "priv:222": JSON.stringify([
      { title: "Dune", author: "Frank Herbert", source: "Telegram", added_at: "2026-11-01T00:00:00Z" },
    ]),
  });
  const dup = buildPrivateBookRecord({
    title: "Dune", author: "Frank Herbert", source: "Telegram",
    kind: "tg", ext: "epub", tgHandle: "KindleBooks", tgPostId: "999", format: "epub",
  });
  check("2 legacy title match: skipped",
    (await recordPrivateBook(kv2, 222, dup)) === false);
  // Corrupt existing JSON: recovered, not thrown, record lands.
  const kv3 = makeKv({ "priv:333": "{not json" });
  check("2 corrupt priv JSON: recovered + added",
    (await recordPrivateBook(kv3, 333, rec)) === true
    && JSON.parse(kv3.map.get("priv:333")).length === 1);
  // Throwing KV: false, never throws.
  const badKv = {
    get: async () => null,
    put: async () => { throw new Error("KV down"); },
    delete: async () => {},
  };
  check("2 throwing KV: false, no throw",
    (await recordPrivateBook(badKv, 444, rec)) === false);
  check("2 missing kv/tgId/record: false",
    (await recordPrivateBook(null, 111, rec)) === false
    && (await recordPrivateBook(kv, 0, rec)) === false
    && (await recordPrivateBook(kv, 111, null)) === false);
}

// --- 3. download links ----------------------------------------------------
const envProxy = { RLIBOOK_KV: makeKv(), PROXY_BASE_URL: PROXY_BASE, PROXY_SIGNING_KEY: PROXY_KEY };
{
  // Drive: direct uc link, unchanged behaviour.
  const d = await privateDownloadUrl(envProxy, "fp", {
    title: "نزهة الزمان", drive_id: "DRIVEFILEID1234567890", format: "pdf",
  }, "https://rlibook.tech", 777);
  check("3 drive: owner-token link, no Drive id leaked",
    d !== null && d.href.startsWith("https://rlibook.tech/api/private-dl?t=v1.")
    && !d.href.includes("DRIVEFILEID") && !d.href.includes("drive.google")
    && d.type === "application/pdf", d ? d.href : "null");
  // Flagged Drive: no link (fail closed).
  const envFlagDrive = {
    RLIBOOK_KV: makeKv({ "flag:drive:DRIVEFILEID1234567890": "1" }),
    PROXY_BASE_URL: PROXY_BASE, PROXY_SIGNING_KEY: PROXY_KEY,
  };
  check("3 flagged drive: no link",
    (await privateDownloadUrl(envFlagDrive, "fp", {
      title: "x", drive_id: "DRIVEFILEID1234567890", format: "pdf",
    }, "https://rlibook.tech", 777)) === null);

  // Telegram: signed proxy URL, v1 token shape.
  const t = await privateDownloadUrl(envProxy, "fp", {
    title: "Dune 2021", tg_handle: "KindleBooks", tg_post: "12345", format: "epub",
  }, "https://rlibook.tech", 777);
  check("3 tg: owner-token link, no handle/post leaked",
    t !== null
    && t.href.startsWith("https://rlibook.tech/api/private-dl?t=v1.")
    && !t.href.toLowerCase().includes("kindlebooks") && !t.href.includes("12345")
    && t.type === "application/epub+zip", t ? t.href : "null");
  check("3 tg: no owner/origin -> null (fail closed, never leaking URL)",
    (await privateDownloadUrl(envProxy, "fp", {
      title: "x", tg_handle: "KindleBooks", tg_post: "12345", format: "epub",
    })) === null);
  check("3 tg: token has three v1 segments",
    t !== null && /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(
      new URL(t.href).searchParams.get("t") || ""),
  );
  // Flagged / hidden: no link.
  const envFlag = {
    RLIBOOK_KV: makeKv({ "flag:kindlebooks:12345": "1" }),
    PROXY_BASE_URL: PROXY_BASE, PROXY_SIGNING_KEY: PROXY_KEY,
  };
  check("3 flagged tg: no link",
    (await privateDownloadUrl(envFlag, "fp", {
      title: "x", tg_handle: "KindleBooks", tg_post: "12345", format: "epub",
    }, "https://rlibook.tech", 777)) === null);
  const envHide = {
    RLIBOOK_KV: makeKv({ "hidden:kindlebooks:12345": "1" }),
    PROXY_BASE_URL: PROXY_BASE, PROXY_SIGNING_KEY: PROXY_KEY,
  };
  check("3 hidden tg: no link",
    (await privateDownloadUrl(envHide, "fp", {
      title: "x", tg_handle: "KindleBooks", tg_post: "12345", format: "epub",
    }, "https://rlibook.tech", 777)) === null);
  // Proxy unconfigured: no link (metadata still shows in the feed).
  check("3 proxy unconfigured: no link",
    (await privateDownloadUrl({ RLIBOOK_KV: makeKv() }, "fp", {
      title: "x", tg_handle: "KindleBooks", tg_post: "12345", format: "epub",
    })) === null);
  // Bad handle / bad post: no link, no crash.
  check("3 bad handle: no link",
    (await privateDownloadUrl(envProxy, "fp", {
      title: "x", tg_handle: "not a handle!", tg_post: "12345", format: "epub",
    })) === null);
  check("3 bad post: no link",
    (await privateDownloadUrl(envProxy, "fp", {
      title: "x", tg_handle: "KindleBooks", tg_post: "abc", format: "epub",
    })) === null);

  // OPDS: Hindawi / DOAB direct URLs.
  const h = await privateDownloadUrl(envProxy, "fp", {
    title: "كتاب هنداوي", lib: "hindawi", id: "13028368", format: "epub",
  });
  check("3 hindawi: direct URL",
    h !== null && h.href === "https://www.hindawi.org/books/13028368.epub");
  const o = await privateDownloadUrl(envProxy, "fp", {
    title: "DOAB Book", lib: "doab", id: "https://library.oapen.org/x.epub", format: "epub",
  });
  check("3 doab: direct URL",
    o !== null && o.href === "https://library.oapen.org/x.epub");
  // No identity at all: no link.
  check("3 no identity: no link",
    (await privateDownloadUrl(envProxy, "fp", { title: "Old upload" })) === null);
  check("3 null book: no link",
    (await privateDownloadUrl(envProxy, "fp", null)) === null);
}

// --- 4. Compression (Item 1, 2026-12-01) -------------------------------
{
  check("4 parseSizeBytes: '2.7 MB' -> bytes",
    parseSizeBytes("2.7 MB") === Math.floor(2.7 * 1024 * 1024));
  check("4 parseSizeBytes: '888.9 KB' -> bytes",
    parseSizeBytes("888.9 KB") === Math.floor(888.9 * 1024));
  check("4 parseSizeBytes: '512 B' -> 512, comma decimal works",
    parseSizeBytes("512 B") === 512 && parseSizeBytes("1,5 MB") === Math.floor(1.5 * 1024 * 1024));
  check("4 parseSizeBytes: byte count passes through, junk -> null",
    parseSizeBytes(2048) === 2048 && parseSizeBytes("junk") === null
    && parseSizeBytes("") === null && parseSizeBytes(null) === null
    && parseSizeBytes(-5) === null);
  check("4 COMPRESSION_MIN_BYTES is 1 MB",
    COMPRESSION_MIN_BYTES === 1024 * 1024);
  check("4 shouldAskCompression: pdf 2 MB + configured -> true",
    shouldAskCompression("pdf", 2 * 1024 * 1024, true) === true);
  check("4 shouldAskCompression: unknown size + configured -> true (ask)",
    shouldAskCompression("epub", null, true) === true);
  check("4 shouldAskCompression: exactly 1 MB -> false (not over)",
    shouldAskCompression("pdf", 1024 * 1024, true) === false);
  check("4 shouldAskCompression: small / mobi / txt / unconfigured -> false",
    shouldAskCompression("pdf", 512 * 1024, true) === false
    && shouldAskCompression("mobi", 5 * 1024 * 1024, true) === false
    && shouldAskCompression("txt", null, true) === false
    && shouldAskCompression("pdf", 5 * 1024 * 1024, false) === false);
  check("4 converterConfigured: both set -> true, either missing -> false",
    converterConfigured({ CONVERTER_URL: "https://c.test", CONVERTER_SECRET: "s" }) === true
    && converterConfigured({ CONVERTER_URL: "https://c.test" }) === false
    && converterConfigured({ CONVERTER_SECRET: "s" }) === false
    && converterConfigured({}) === false);
  check("4 compressionLinkTitle: orig / 150 / 100 / 72 / unknown",
    compressionLinkTitle("orig") === "الملف الأصلي (بدون ضغط)"
    && compressionLinkTitle(150) === "150 DPI ✅ موصى به"
    && compressionLinkTitle(100) === "100 DPI"
    && compressionLinkTitle(72) === "72 DPI"
    && compressionLinkTitle(999) === "");
}

// --- 4b. compressedBlobUrl + privateDownloadUrls -----------------------
{
  const envConv = {
    RLIBOOK_KV: makeKv(),
    PROXY_BASE_URL: PROXY_BASE,
    PROXY_SIGNING_KEY: PROXY_KEY,
    CONVERTER_URL: "https://converter.test",
    CONVERTER_SECRET: "s3cret",
  };
  const ORIGIN = "https://rlibook.tech";
  const blob = await compressedBlobUrl(envConv, ORIGIN, "KindleBooks", 12345, "epub", 150);
  check("4b blob URL: absolute, /api/dl-compressed?b=<v1 token>&dpi=150",
    typeof blob === "string"
    && blob.startsWith(ORIGIN + "/api/dl-compressed?b=v1.")
    && blob.includes("&dpi=150"),
    blob);
  check("4b blob URL carries no handle in plain text",
    blob !== null && !blob.includes("KindleBooks") && !blob.includes("kindlebooks"));
  const blobOrig = await compressedBlobUrl(envConv, ORIGIN, "KindleBooks", 12345, "epub", "orig");
  check("4b blob dpi=orig works",
    typeof blobOrig === "string" && blobOrig.includes("&dpi=orig"), blobOrig);
  check("4b blob: proxy unconfigured / bad handle / no origin / bad dpi -> null",
    (await compressedBlobUrl({ RLIBOOK_KV: makeKv() }, ORIGIN, "KindleBooks", 12345, "epub", 150)) === null
    && (await compressedBlobUrl(envConv, ORIGIN, "not a handle!", 12345, "epub", 150)) === null
    && (await compressedBlobUrl(envConv, "", "KindleBooks", 12345, "epub", 150)) === null
    && (await compressedBlobUrl(envConv, ORIGIN, "KindleBooks", 12345, "epub", 999)) === null);

  const tgBook = {
    title: "Dune 2021", tg_handle: "KindleBooks", tg_post: "12345",
    format: "epub", size: "2.5 MB",
  };
  const links = await privateDownloadUrls(envConv, "fp", tgBook, ORIGIN, 777);
  check("4b tg book 2.5 MB + converter -> 4 links (orig + 150 + 100 + 72)",
    links.length === 4, `links=${links.length}`);
  check("4b original is the owner-token link (no handle)",
    links[0].href.startsWith(ORIGIN + "/api/private-dl?t=v1.")
    && !links[0].href.toLowerCase().includes("kindlebooks"),
    links[0].href);
  check("4b titles are distinct: orig / 150 recommended / 100 / 72",
    links.map((l) => l.title).join("|")
    === "الملف الأصلي (بدون ضغط)|150 DPI ✅ موصى به|100 DPI|72 DPI",
    links.map((l) => l.title).join("|"));
  check("4b variants ride the owner token with dpi=",
    links.slice(1).every((l) => l.href.includes("/api/private-dl?t=v1.")
      && /&dpi=(150|100|72)$/.test(l.href)),
    links.map((l) => l.href).join(" | "));
  const small = await privateDownloadUrls(envConv, "fp", { ...tgBook, size: "800 KB" }, ORIGIN, 777);
  check("4b tg book 800 KB -> 1 link, no title",
    small.length === 1 && small[0].title === undefined, `links=${small.length}`);
  const unknown = await privateDownloadUrls(envConv, "fp", { ...tgBook, size: undefined }, ORIGIN, 777);
  check("4b tg book unknown size -> 4 links (ask rule)",
    unknown.length === 4, `links=${unknown.length}`);
  const drive = await privateDownloadUrls(envConv, "fp",
    { title: "Drive", drive_id: "DRIVEFILEID1234567890", format: "pdf" }, ORIGIN, 777);
  check("4b drive book + converter -> 1 owner-token link, no variants, no Drive id",
    drive.length === 1 && drive[0].href.includes("/api/private-dl?t=v1.")
    && !drive[0].href.includes("DRIVEFILEID"),
    drive.map((l) => l.href).join(" | "));
  const flaggedEnv = {
    ...envConv,
    RLIBOOK_KV: makeKv({ "flag:kindlebooks:12345": "1" }),
  };
  check("4b flagged tg book -> [] (no links at all)",
    (await privateDownloadUrls(flaggedEnv, "fp", tgBook, ORIGIN, 777)).length === 0);
  check("4b proxy unconfigured -> []",
    (await privateDownloadUrls({ RLIBOOK_KV: makeKv(), CONVERTER_URL: "https://c.test", CONVERTER_SECRET: "s" }, "fp", tgBook, ORIGIN, 777)).length === 0);
  check("4b null book -> []",
    (await privateDownloadUrls(envConv, "fp", null, ORIGIN)).length === 0);
}

// --- 5. owner-only token (2026-12-15) ---------------------------------
{
  const book = { title: "x", tg_handle: "KindleBooks", tg_post: "12345", format: "epub" };
  const tok = await makePrivateDlToken(envProxy, 777, book, 1000000);
  const payload = await verifyPrivateDlToken(PROXY_KEY, tok, 1000100);
  check("5 token verifies for owner, payload has no handle/post",
    payload !== null && payload.u === 777 && payload.f === "epub"
    && !JSON.stringify(payload).toLowerCase().includes("kindlebooks")
    && !JSON.stringify(payload).includes("12345"));
  check("5 expired token (600s TTL) -> null",
    (await verifyPrivateDlToken(PROXY_KEY, tok, 1000000 + 601)) === null);
  check("5 wrong key / tampered -> null",
    (await verifyPrivateDlToken("other_key", tok, 1000100)) === null
    && (await verifyPrivateDlToken(PROXY_KEY, tok.slice(0, -2) + "aa", 1000100)) === null);
  const refMine = await privateBookRef(PROXY_KEY, 777, privateBookIdentity(book));
  const refOther = await privateBookRef(PROXY_KEY, 888, privateBookIdentity(book));
  check("5 ref is owner-bound (other owner cannot match)",
    payload.r === refMine && refMine !== refOther);
  check("5 no signing key / public OPDS book -> no token",
    (await makePrivateDlToken({ RLIBOOK_KV: makeKv() }, 777, book)) === null
    && (await makePrivateDlToken(envProxy, 777, { lib: "hindawi", id: "1", format: "epub" })) === null);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
