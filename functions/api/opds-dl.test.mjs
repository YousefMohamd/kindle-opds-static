// Test for the OPDS direct-download route (functions/api/opds-dl.js,
// KOReader fix A, 2026-12-01) + the id-token helpers in
// functions/api/dl-token.js (makeOpdsDlToken / verifyOpdsDlToken).
// Standalone Node script — run from the repo root:
//   node functions/api/opds-dl.test.mjs
// No network, no production KV/D1, no deploy. Exit 0 = all pass.
//
// Pins:
//   1. Token round-trip: verifies for the right id+format; wrong
//      id / wrong format / expired / tampered / wrong purpose /
//      wrong key -> false. The payload carries ONLY id+format+
//      purpose — no "h" field, no channel handle anywhere.
//   2. Happy path: 200, the proxy bytes streamed back, book MIME,
//      attachment Content-Disposition with a title slug filename,
//      no handle in any response header.
//   3. Gates: bad params -> 400; bad/expired token -> 403; unknown
//      id / non-Telegram kind / format mismatch -> 404; hidden
//      book -> 403; flagged book -> 200 (flag is badge-only, flag
//      policy 2026-12-01 — NOT a delivery gate); no signing key /
//      no proxy base / no D1 -> 503; proxy 404 -> 404, proxy 429
//      -> 429, proxy 500 / fetch throw -> degraded 503 text
//      (2026-12-15, was opaque 502); POST -> 405. Bot API path
//      + Range + degraded body: bot-dl.test.mjs §6.
// The signing key + proxy URL below are FAKE test data.

import {
  makeOpdsDlToken,
  verifyOpdsDlToken,
  makeToken,
} from "./dl-token.js";
import { onRequest, downloadFilename } from "./opds-dl.js";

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

const KEY = "test-signing-key-32-bytes-long!!";
const WRONG_KEY = "wrong-signing-key-32-bytes-long!";
const PROXY = "https://proxy.test";
const NOW = Math.floor(Date.now() / 1000);

function b64urlDecode(str) {
  const clean = String(str).replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(Buffer.from(clean, "base64").toString("utf8"));
}
function payloadOf(token) {
  return b64urlDecode(token.split(".")[1]);
}

// --- fake D1 ---------------------------------------------------------
const ROWS = [
  { id: 1042, title: "Dune", url: "https://t.me/SomeChannel/50042", ext: "epub", kind: "channel" },
  { id: 1043, title: "Mobi Book", url: "https://t.me/SomeChannel/50043", ext: "mobi", kind: "group" },
  { id: 1044, title: "Drive Book", url: "https://drive.google.com/file/d/DRIVEFILE123456/view", ext: "pdf", kind: "drive" },
];
function makeDb(rows = ROWS) {
  return {
    prepare(sql) {
      return {
        bind(id) {
          return {
            async first() {
              return rows.find((r) => r.id === id && (r.kind === "channel" || r.kind === "group")) || null;
            },
          };
        },
      };
    },
  };
}

// --- fake KV (hidden only) -------------------------------------------
function makeKv(hidden = {}) {
  return {
    async get(key) {
      return key in hidden ? hidden[key] : null;
    },
  };
}

// --- fake proxy fetch -------------------------------------------------
const EPUB_BODY = "PK\u0003\u0004fake-epub-bytesPK\u0005\u0006" + "\u0000".repeat(18);
function makeProxyFetch({ status = 200, body = EPUB_BODY } = {}) {
  const calls = [];
  const fn = async (u) => {
    calls.push(String(u));
    return new Response(body, {
      status,
      headers: { "content-length": String(new TextEncoder().encode(body).length) },
    });
  };
  fn.calls = calls;
  return fn;
}

function env(over = {}) {
  return {
    PROXY_SIGNING_KEY: KEY,
    PROXY_BASE_URL: PROXY,
    RLIBOOK_KV: makeKv(),
    TG_D1: makeDb(),
    ...over,
  };
}

async function call(e, path, method = "GET") {
  const res = await onRequest({
    request: new Request("https://rlibook.tech" + path, { method }),
    env: e,
  });
  return { status: res.status, body: await res.text(), headers: res.headers };
}

// ================= 1. token helpers ==================================
console.log("1. Opds-dl token:");
{
  const tok = await makeOpdsDlToken(KEY, 1042, "epub", 600, NOW);
  check("1a verifies for the right id+format",
    (await verifyOpdsDlToken(KEY, tok, 1042, "epub", NOW)) === true);
  check("1b wrong id -> false",
    (await verifyOpdsDlToken(KEY, tok, 1043, "epub", NOW)) === false);
  check("1c wrong format -> false",
    (await verifyOpdsDlToken(KEY, tok, 1042, "pdf", NOW)) === false);
  check("1d expired -> false",
    (await verifyOpdsDlToken(KEY, tok, 1042, "epub", NOW + 601)) === false);
  check("1e wrong key -> false",
    (await verifyOpdsDlToken(WRONG_KEY, tok, 1042, "epub", NOW)) === false);
  check("1f tampered payload -> false",
    (await verifyOpdsDlToken(KEY, tok.slice(0, -2) + "xx", 1042, "epub", NOW)) === false);
  const payload = payloadOf(tok);
  check("1g payload carries id+format+purpose only (no handle field)",
    payload.id === 1042 && payload.f === "epub" && payload.k === "opds-dl" && !("h" in payload) && !("p" in payload),
    JSON.stringify(payload));
  check("1h payload never contains the channel name",
    !JSON.stringify(payload).includes("SomeChannel"));
  // A reader token (k:"read") is NOT an opds-dl token, and an
  // opds-dl token is NOT a download token: the purpose field
  // separates them.
  const dlTok = await makeToken(KEY, "somechannel", 50042, "epub", 600, NOW);
  check("1i a proxy download token does not verify as opds-dl",
    (await verifyOpdsDlToken(KEY, dlTok, 1042, "epub", NOW)) === false);
  check("1j downloadFilename is the §26 name ([RliBook] slug [- author]), falls back to book-<id>",
    downloadFilename("Dune: Part One!", 1042, "epub") === "[RliBook] dune-part-one.epub"
    && downloadFilename("Dune", 1042, "epub", "Frank Herbert") === "[RliBook] dune - frank-herbert.epub"
    && downloadFilename("كتاب عربي", 1042, "epub") === "[RliBook] book-1042.epub");
}

// ================= 2. happy path =====================================
console.log("2. Happy path:");
{
  const tok = await makeOpdsDlToken(KEY, 1042, "epub", 600);
  const proxy = makeProxyFetch();
  const saved = globalThis.fetch;
  globalThis.fetch = proxy;
  try {
    const r = await call(env(), `/api/opds-dl?id=1042&f=epub&t=${encodeURIComponent(tok)}`);
    check("2a 200 + proxy bytes", r.status === 200 && r.body === EPUB_BODY, "status=" + r.status);
    check("2b content-type is the book MIME",
      r.headers.get("content-type") === "application/epub+zip", r.headers.get("content-type"));
    check("2c attachment filename is the §26 name",
      (r.headers.get("content-disposition") || "").includes('filename="[RliBook] dune.epub"'),
      r.headers.get("content-disposition"));
    check("2d no channel handle in any response header",
      ![...r.headers.values()].join(" ").includes("SomeChannel"));
    check("2e proxy fetched with the numeric (h, p, f) URL + a v1 token",
      proxy.calls.length === 1
      && proxy.calls[0].startsWith(PROXY + "/dl?h=somechannel&p=50042&f=epub&t=v1."),
      proxy.calls[0] || "");
    check("2f no-store (never cached under a shared URL)",
      r.headers.get("cache-control") === "no-store");
  } finally {
    globalThis.fetch = saved;
  }
}

// ================= 3. token gates ====================================
console.log("3. Token gates:");
{
  const tok = await makeOpdsDlToken(KEY, 1042, "epub", 600);
  const proxy = makeProxyFetch();
  const saved = globalThis.fetch;
  globalThis.fetch = proxy;
  try {
    const bad = await call(env(), `/api/opds-dl?id=1042&f=epub&t=${encodeURIComponent(tok)}x`);
    check("3a tampered token -> 403", bad.status === 403, "status=" + bad.status);
    const otherId = await makeOpdsDlToken(KEY, 1043, "mobi", 600);
    const wrongBook = await call(env(), `/api/opds-dl?id=1042&f=epub&t=${encodeURIComponent(otherId)}`);
    check("3b token for another book -> 403", wrongBook.status === 403);
    const expired = await makeOpdsDlToken(KEY, 1042, "epub", 60, NOW - 120);
    const exp = await call(env(), `/api/opds-dl?id=1042&f=epub&t=${encodeURIComponent(expired)}`);
    check("3c expired token -> 403", exp.status === 403);
    check("3d no proxy call on a refused token", proxy.calls.length === 0, "calls=" + proxy.calls.length);
  } finally {
    globalThis.fetch = saved;
  }
}

// ================= 4. params / lookup ================================
console.log("4. Params + lookup:");
{
  const tok = await makeOpdsDlToken(KEY, 1042, "epub", 600);
  const saved = globalThis.fetch;
  globalThis.fetch = makeProxyFetch();
  try {
    check("4a bad id -> 400", (await call(env(), `/api/opds-dl?id=abc&f=epub&t=${tok}`)).status === 400);
    check("4b bad format -> 400", (await call(env(), `/api/opds-dl?id=1042&f=bogus&t=${tok}`)).status === 400);
    check("4c missing token -> 400", (await call(env(), "/api/opds-dl?id=1042&f=epub")).status === 400);
    const tok9999 = await makeOpdsDlToken(KEY, 9999, "epub", 600);
    check("4d unknown id -> 404",
      (await call(env(), `/api/opds-dl?id=9999&f=epub&t=${encodeURIComponent(tok9999)}`)).status === 404);
    const tokDrive = await makeOpdsDlToken(KEY, 1044, "pdf", 600);
    check("4e non-Telegram kind (drive) -> 404",
      (await call(env(), `/api/opds-dl?id=1044&f=pdf&t=${encodeURIComponent(tokDrive)}`)).status === 404);
    const tokMobi = await makeOpdsDlToken(KEY, 1042, "mobi", 600);
    check("4f format mismatch vs the D1 row -> 404",
      (await call(env(), `/api/opds-dl?id=1042&f=mobi&t=${encodeURIComponent(tokMobi)}`)).status === 404);
    check("4g POST -> 405",
      (await call(env(), `/api/opds-dl?id=1042&f=epub&t=${tok}`, "POST")).status === 405);
  } finally {
    globalThis.fetch = saved;
  }
}

// ================= 5. hidden vs flagged ==============================
console.log("5. Hidden vs flagged:");
{
  const tok = await makeOpdsDlToken(KEY, 1042, "epub", 600);
  const saved = globalThis.fetch;
  globalThis.fetch = makeProxyFetch();
  try {
    const hiddenEnv = env({ RLIBOOK_KV: makeKv({ "hidden:somechannel:50042": "1" }) });
    check("5a hidden book -> 403",
      (await call(hiddenEnv, `/api/opds-dl?id=1042&f=epub&t=${encodeURIComponent(tok)}`)).status === 403);
    const flaggedEnv = env({ RLIBOOK_KV: makeKv({ "flag:somechannel:50042": "1" }) });
    const flagged = await call(flaggedEnv, `/api/opds-dl?id=1042&f=epub&t=${encodeURIComponent(tok)}`);
    check("5b flagged book still downloads (flag is badge-only, 2026-12-01)",
      flagged.status === 200, "status=" + flagged.status);
  } finally {
    globalThis.fetch = saved;
  }
}

// ================= 6. config / proxy failures ========================
console.log("6. Config + proxy failures:");
{
  const tok = await makeOpdsDlToken(KEY, 1042, "epub", 600);
  const saved = globalThis.fetch;
  try {
    globalThis.fetch = makeProxyFetch();
    check("6a no signing key -> 503",
      (await call(env({ PROXY_SIGNING_KEY: "" }), `/api/opds-dl?id=1042&f=epub&t=${encodeURIComponent(tok)}`)).status === 503);
    check("6b no proxy base -> 503",
      (await call(env({ PROXY_BASE_URL: "" }), `/api/opds-dl?id=1042&f=epub&t=${encodeURIComponent(tok)}`)).status === 503);
    check("6c no D1 -> 503",
      (await call(env({ TG_D1: undefined }), `/api/opds-dl?id=1042&f=epub&t=${encodeURIComponent(tok)}`)).status === 503);
    globalThis.fetch = makeProxyFetch({ status: 404, body: "no book" });
    check("6d proxy 404 -> 404",
      (await call(env(), `/api/opds-dl?id=1042&f=epub&t=${encodeURIComponent(tok)}`)).status === 404);
    globalThis.fetch = makeProxyFetch({ status: 429, body: "slow down" });
    check("6e proxy 429 -> 429",
      (await call(env(), `/api/opds-dl?id=1042&f=epub&t=${encodeURIComponent(tok)}`)).status === 429);
    globalThis.fetch = makeProxyFetch({ status: 500, body: "boom" });
    check("6f proxy 500 -> degraded 503",
      (await call(env(), `/api/opds-dl?id=1042&f=epub&t=${encodeURIComponent(tok)}`)).status === 503);
    globalThis.fetch = async () => { throw new Error("network down"); };
    check("6g fetch throw -> degraded 503",
      (await call(env(), `/api/opds-dl?id=1042&f=epub&t=${encodeURIComponent(tok)}`)).status === 503);
  } finally {
    globalThis.fetch = saved;
  }
}

// ================= 7. Compression ?dpi= (Item 1) ====================
console.log("7. Compression ?dpi= (Item 1):");
{
  const enc = new TextEncoder();
  const ORIG_PDF = "%PDF-ORIGINAL-BYTES-0123456789\n%%EOF";
  const SMALL_PDF = "%PDF-SMALL\n%%EOF";
  const HTML = "<html>proxy error</html>";
  const CONV_URL = "https://converter.test";
  const convEnv = (over = {}) => env({
    CONVERTER_URL: CONV_URL,
    CONVERTER_SECRET: "test-converter-secret",
    ...over,
  });
  // Dual mock: the proxy returns the original bytes (with
  // arrayBuffer, like a real fetch Response); the converter
  // returns the smaller bytes. Captures converter calls.
  function makeDualFetch({ proxyBody = ORIG_PDF, proxyStatus = 200, proxyLength = null, convBody = SMALL_PDF, convStatus = 200, convError = false, convThrows = false } = {}) {
    const calls = { proxy: 0, conv: 0, convDpi: [] };
    const fn = async (u, opts = {}) => {
      const s = String(u);
      if (s.startsWith(CONV_URL + "/compress")) {
        calls.conv++;
        calls.convDpi.push(new URL(s).searchParams.get("max_dpi"));
        if (convThrows) throw new Error("converter down");
        return {
          ok: convStatus >= 200 && convStatus < 300,
          status: convStatus,
          headers: {
            get: (n) => {
              const k = n.toLowerCase();
              if (k === "x-compress-error") return convError ? "boom" : null;
              if (k === "x-compress-saved-pct") return "55.5";
              return null;
            },
          },
          async arrayBuffer() { return enc.encode(convBody).buffer; },
        };
      }
      if (s.startsWith(PROXY)) {
        calls.proxy++;
        return {
          ok: proxyStatus >= 200 && proxyStatus < 300,
          status: proxyStatus,
          headers: {
            get: (n) => (n.toLowerCase() === "content-length"
              ? String(proxyLength !== null ? proxyLength : enc.encode(proxyBody).length) : null),
          },
          body: proxyBody,
          async arrayBuffer() { return enc.encode(proxyBody).buffer; },
        };
      }
      throw new Error("unexpected fetch: " + s);
    };
    fn.calls = calls;
    return fn;
  }
  const PDF_ROWS = [
    { id: 1050, title: "Pdf Book", url: "https://t.me/SomeChannel/50050", ext: "pdf", kind: "channel" },
  ];
  const pdfTok = async (dpi) => {
    const tok = await makeOpdsDlToken(KEY, 1050, "pdf", 600);
    return `/api/opds-dl?id=1050&f=pdf&t=${encodeURIComponent(tok)}` + (dpi ? `&dpi=${dpi}` : "");
  };
  const epubTok = async (dpi) => {
    const tok = await makeOpdsDlToken(KEY, 1042, "epub", 600);
    return `/api/opds-dl?id=1042&f=epub&t=${encodeURIComponent(tok)}` + (dpi ? `&dpi=${dpi}` : "");
  };
  async function callWith(e, path, fetchImpl) {
    const saved = globalThis.fetch;
    globalThis.fetch = fetchImpl;
    try {
      const res = await onRequest({
        request: new Request("https://rlibook.tech" + path, { method: "GET" }),
        env: e,
      });
      return { status: res.status, body: await res.text(), headers: res.headers };
    } finally {
      globalThis.fetch = saved;
    }
  }

  // 7a. dpi=150 -> 200 with the COMPRESSED bytes + saved-pct header.
  {
    const fetchImpl = makeDualFetch();
    const r = await callWith(convEnv({ TG_D1: makeDb(PDF_ROWS) }), await pdfTok("150"), fetchImpl);
    check("7a dpi=150 -> 200 compressed bytes (not the original)",
      r.status === 200 && r.body === SMALL_PDF, `status=${r.status} body=${r.body}`);
    check("7a2 X-Compress-Saved-Pct header is the computed saving",
      r.headers.get("x-compress-saved-pct")
      === ((100 * (ORIG_PDF.length - SMALL_PDF.length)) / ORIG_PDF.length).toFixed(1),
      r.headers.get("x-compress-saved-pct"));
    check("7a3 converter called once at dpi=150",
      fetchImpl.calls.conv === 1 && fetchImpl.calls.convDpi[0] === "150",
      `conv=${fetchImpl.calls.conv} dpi=${fetchImpl.calls.convDpi}`);
  }
  // 7b. Converter 500 -> 200 with the ORIGINAL bytes (soft-fail
  // serves the original — this route streams bytes, never 302s).
  {
    const fetchImpl = makeDualFetch({ convStatus: 500 });
    const r = await callWith(convEnv({ TG_D1: makeDb(PDF_ROWS) }), await pdfTok("100"), fetchImpl);
    check("7b converter 500 -> 200 original bytes (soft-fail)",
      r.status === 200 && r.body === ORIG_PDF, `status=${r.status} body=${r.body}`);
  }
  // 7c. dpi=orig -> original bytes, converter never called.
  {
    const fetchImpl = makeDualFetch();
    const r = await callWith(convEnv({ TG_D1: makeDb(PDF_ROWS) }), await pdfTok("orig"), fetchImpl);
    check("7c dpi=orig -> 200 original bytes, no converter call",
      r.status === 200 && r.body === ORIG_PDF && fetchImpl.calls.conv === 0,
      `status=${r.status} conv=${fetchImpl.calls.conv}`);
  }
  // 7d. No dpi -> original bytes, converter never called (regression).
  {
    const fetchImpl = makeDualFetch();
    const r = await callWith(convEnv({ TG_D1: makeDb(PDF_ROWS) }), await pdfTok(null), fetchImpl);
    check("7d no dpi -> 200 original bytes, no converter call",
      r.status === 200 && r.body === ORIG_PDF && fetchImpl.calls.conv === 0,
      `status=${r.status} conv=${fetchImpl.calls.conv}`);
  }
  // 7e. MOBI + dpi=150 -> original bytes (not compressible).
  {
    const MOBI_BODY = "\u0000".repeat(60) + "BOOKMOBI" + "0123456789";
    const fetchImpl = makeDualFetch({ proxyBody: MOBI_BODY });
    const tok = await makeOpdsDlToken(KEY, 1043, "mobi", 600);
    const r = await callWith(convEnv(),
      `/api/opds-dl?id=1043&f=mobi&t=${encodeURIComponent(tok)}&dpi=150`, fetchImpl);
    check("7e MOBI + dpi=150 -> 200 original bytes, no converter call",
      r.status === 200 && r.body === MOBI_BODY && fetchImpl.calls.conv === 0,
      `status=${r.status} body=${r.body} conv=${fetchImpl.calls.conv}`);
  }
  // 7f. Invalid dpi -> treated as absent (original bytes).
  {
    const fetchImpl = makeDualFetch();
    const r = await callWith(convEnv({ TG_D1: makeDb(PDF_ROWS) }), await pdfTok("999"), fetchImpl);
    check("7f dpi=999 (invalid) -> 200 original bytes, no converter call",
      r.status === 200 && r.body === ORIG_PDF && fetchImpl.calls.conv === 0,
      `status=${r.status} conv=${fetchImpl.calls.conv}`);
  }
  // 7g. Converter unconfigured + dpi=150 -> original bytes.
  {
    const fetchImpl = makeDualFetch();
    const r = await callWith(env({ TG_D1: makeDb(PDF_ROWS) }), await pdfTok("150"), fetchImpl);
    check("7g converter unconfigured + dpi=150 -> 200 original bytes, no converter call",
      r.status === 200 && r.body === ORIG_PDF && fetchImpl.calls.conv === 0,
      `status=${r.status} conv=${fetchImpl.calls.conv}`);
  }
  // 7h. Declared size over the 10 MB converter max -> the original
  // stream, converter never called.
  {
    const fetchImpl = makeDualFetch({ proxyLength: 10 * 1024 * 1024 + 1 });
    const r = await callWith(convEnv({ TG_D1: makeDb(PDF_ROWS) }), await pdfTok("150"), fetchImpl);
    check("7h oversized (declared > 10 MB) -> 200 original bytes, no converter call",
      r.status === 200 && r.body === ORIG_PDF && fetchImpl.calls.conv === 0,
      `status=${r.status} conv=${fetchImpl.calls.conv}`);
  }
  // 7i. Bad magic bytes -> honest 502, converter never called
  // (2026-12-23 audit: never serve the corrupt bytes).
  {
    const fetchImpl = makeDualFetch({ proxyBody: HTML });
    const r = await callWith(convEnv({ TG_D1: makeDb(PDF_ROWS) }), await pdfTok("72"), fetchImpl);
    check("7i bad magic (HTML) -> 502 honest refusal, no converter call",
      r.status === 502 && r.body !== HTML && fetchImpl.calls.conv === 0,
      `status=${r.status} body=${r.body} conv=${fetchImpl.calls.conv}`);
  }
  // 7j. EPUB row compresses too (not just PDF) — the proxy bytes
  // must carry EPUB (PK) magic, or the magic check refuses
  // honestly (that is the point of 7i).
  {
    const EPUB_ORIG = "PK\u0003\u0004EPUB-ORIGINAL-BYTESPK\u0005\u0006" + "\u0000".repeat(18);
    const EPUB_SMALL = "PK\u0003\u0004SMALLPK\u0005\u0006" + "\u0000".repeat(18);
    const fetchImpl = makeDualFetch({ proxyBody: EPUB_ORIG, convBody: EPUB_SMALL });
    const r = await callWith(convEnv(), await epubTok("150"), fetchImpl);
    check("7j EPUB + dpi=150 -> 200 compressed bytes",
      r.status === 200 && r.body === EPUB_SMALL && fetchImpl.calls.conv === 1,
      `status=${r.status} body=${JSON.stringify(r.body)} conv=${fetchImpl.calls.conv}`);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
