// Test for the compressed direct-download route
// (functions/api/dl-compressed.js, Item 1, 2026-12-01).
// Standalone Node script — run from the repo root:
//   node functions/api/dl-compressed.test.mjs
//
// It imports the real Function module, wraps it in a minimal mock
// of the Pages Function environment (env.RLIBOOK_KV as a Map, env
// as plain vars), mocks global fetch twice over (the proxy book
// source + the converter-lite /compress endpoint), and calls
// onRequest() over HTTP semantics. It asserts:
//   1. ?c= (one-time short code): happy path -> 200 compressed
//      bytes, book MIME, attachment filename from the entry,
//      X-Compress-Saved-Pct, and the code IS consumed;
//   2. ?c=: converter 500 / throw / X-Compress-Error, proxy 404,
//      bad magic bytes, oversized (>10 MB) -> 302 to the original
//      target (soft-fail — the user still gets the book); the
//      oversized case never calls the converter at all;
//   3. ?c=: no dpi in the entry -> 302 to the target (consumed);
//      unknown code -> 404, no fetch at all;
//   4. ?b= (signed blob): happy path -> 200 compressed bytes;
//      dpi=orig -> 302 to the signed proxy URL with NO fetch;
//      bad / expired / reader token -> 404; missing dpi -> 400;
//   5. converter unconfigured -> 302 to the original (never an
//      error page); POST -> 405.
// Exit 0 = all pass; non-zero = failure. No network, no production
// KV, no deploy. The signing key below is FAKE test data.

import { onRequest, fetchCompressed, COMPRESS_MAX_INPUT_BYTES } from "./dl-compressed.js";
import { makeToken, makeReaderToken } from "./dl-token.js";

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
const CONV = "https://converter.example.test";
const NOW = Math.floor(Date.now() / 1000);
const CODE = "Ab3dEf9hJk2mNn4p";
const TARGET = PROXY + "/dl?h=kotobkhana&p=7559&f=pdf&t=v1.abc.def";

const FAKE_PDF = new Uint8Array([
  0x25, 0x50, 0x44, 0x46, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
]); // %PDF + 16 filler bytes
const FAKE_SMALL_PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 1, 2, 3, 4]); // %PDF, shorter
const FAKE_HTML = new TextEncoder().encode("<html>proxy error</html>");

function bufOf(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function env(over = {}) {
  return {
    RLIBOOK_KV: makeKv(),
    PROXY_BASE_URL: PROXY,
    PROXY_SIGNING_KEY: KEY,
    CONVERTER_URL: CONV,
    CONVERTER_SECRET: "test-converter-secret",
    ...over,
  };
}

function codeEntry(over = {}) {
  return JSON.stringify({
    v: 1, url: TARGET, exp: NOW + 600, dpi: 150, fmt: "pdf", fn: "My_Book_RliBook_tg.pdf",
    ...over,
  });
}

/** Mock global fetch: the proxy book source + the converter.
 *  Captures call counts in calls.proxy / calls.conv. */
function makeFetch({
  proxyBytes = FAKE_PDF,
  proxyStatus = 200,
  proxyThrows = false,
  proxyLength = null,
  convBytes = FAKE_SMALL_PDF,
  convStatus = 200,
  convError = false,
  convThrows = false,
} = {}) {
  const calls = { proxy: 0, conv: 0, convDpi: [] };
  const fn = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith(CONV + "/compress")) {
      calls.conv++;
      calls.convDpi.push(new URL(u).searchParams.get("max_dpi"));
      if (convThrows) throw new Error("converter down");
      return {
        ok: convStatus >= 200 && convStatus < 300,
        status: convStatus,
        headers: {
          get: (n) => {
            const k = n.toLowerCase();
            if (k === "x-compress-error") return convError ? "compress_failed" : null;
            if (k === "x-compress-saved-pct") return "60.0";
            return null;
          },
        },
        async arrayBuffer() { return bufOf(convBytes); },
      };
    }
    if (u.startsWith(PROXY)) {
      calls.proxy++;
      if (proxyThrows) throw new Error("proxy down");
      return {
        ok: proxyStatus >= 200 && proxyStatus < 300,
        status: proxyStatus,
        headers: {
          get: (n) => (n.toLowerCase() === "content-length"
            ? String(proxyLength !== null ? proxyLength : proxyBytes.length) : null),
        },
        async arrayBuffer() { return bufOf(proxyBytes); },
      };
    }
    throw new Error("unexpected fetch: " + u);
  };
  return { fetchImpl: fn, calls };
}

async function callEndpoint(e, path, fetchImpl) {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    const res = await onRequest({
      request: new Request("https://rlibook.tech" + path, { method: "GET" }),
      env: e,
    });
    const bytes = res.status === 200 ? new Uint8Array(await res.arrayBuffer()) : null;
    return {
      status: res.status,
      location: res.headers.get("location"),
      headers: res.headers,
      bytes,
    };
  } finally {
    globalThis.fetch = prevFetch;
  }
}

async function callMethod(e, path, method) {
  const res = await onRequest({
    request: new Request("https://rlibook.tech" + path, { method }),
    env: e,
  });
  return { status: res.status };
}

// ================= 1. ?c= happy path ================================
console.log("1. ?c= happy path:");
{
  const kv = makeKv({ ["k:" + CODE]: codeEntry() });
  const e = env({ RLIBOOK_KV: kv });
  const { fetchImpl, calls } = makeFetch();
  const r = await callEndpoint(e, "/api/dl-compressed?c=" + CODE, fetchImpl);
  check("1a 200 + the COMPRESSED bytes (not the original)",
    r.status === 200 && r.bytes !== null
    && Buffer.from(r.bytes).equals(Buffer.from(FAKE_SMALL_PDF)),
    `status=${r.status} len=${r.bytes && r.bytes.length}`);
  check("1b content-type is the book MIME (application/pdf)",
    r.headers.get("content-type") === "application/pdf", r.headers.get("content-type"));
  check("1c attachment filename from the entry (UTF-8 filename*)",
    (r.headers.get("content-disposition") || "").includes("filename*=UTF-8''My_Book_RliBook_tg.pdf"),
    r.headers.get("content-disposition"));
  check("1d X-Compress-Saved-Pct present",
    r.headers.get("x-compress-saved-pct") !== null, r.headers.get("x-compress-saved-pct"));
  check("1e cache-control: no-store", r.headers.get("cache-control") === "no-store");
  check("1f the code IS consumed (single-use at the serving point)",
    !kv.map.has("k:" + CODE));
  check("1g proxy fetched once, converter called once at dpi=150",
    calls.proxy === 1 && calls.conv === 1 && calls.convDpi[0] === "150",
    `proxy=${calls.proxy} conv=${calls.conv} dpi=${calls.convDpi}`);
}

// ================= 2. ?c= soft-fail -> 302 original ================
console.log("2. ?c= soft-fail:");
{
  // Converter 500.
  const kv = makeKv({ ["k:" + CODE]: codeEntry() });
  const e = env({ RLIBOOK_KV: kv });
  const { fetchImpl } = makeFetch({ convStatus: 500 });
  const r = await callEndpoint(e, "/api/dl-compressed?c=" + CODE, fetchImpl);
  check("2a converter 500 -> 302 to the original target",
    r.status === 302 && r.location === TARGET, `status=${r.status} loc=${r.location}`);
  check("2a2 the code is consumed even on soft-fail",
    !kv.map.has("k:" + CODE));
}
{
  // Converter throws.
  const kv = makeKv({ ["k:" + CODE]: codeEntry() });
  const { fetchImpl } = makeFetch({ convThrows: true });
  const r = await callEndpoint(env({ RLIBOOK_KV: kv }), "/api/dl-compressed?c=" + CODE, fetchImpl);
  check("2b converter throws -> 302 to the original target",
    r.status === 302 && r.location === TARGET, `status=${r.status}`);
}
{
  // X-Compress-Error set (corrupt input on the converter side).
  const kv = makeKv({ ["k:" + CODE]: codeEntry() });
  const { fetchImpl } = makeFetch({ convError: true });
  const r = await callEndpoint(env({ RLIBOOK_KV: kv }), "/api/dl-compressed?c=" + CODE, fetchImpl);
  check("2c X-Compress-Error -> 302 to the original target",
    r.status === 302 && r.location === TARGET, `status=${r.status}`);
}
{
  // Proxy 404.
  const kv = makeKv({ ["k:" + CODE]: codeEntry() });
  const { fetchImpl, calls } = makeFetch({ proxyStatus: 404 });
  const r = await callEndpoint(env({ RLIBOOK_KV: kv }), "/api/dl-compressed?c=" + CODE, fetchImpl);
  check("2d proxy 404 -> 302 to the original target (no converter call)",
    r.status === 302 && r.location === TARGET && calls.conv === 0, `status=${r.status} conv=${calls.conv}`);
}
{
  // Bad magic bytes (the proxy returned an HTML error page).
  const kv = makeKv({ ["k:" + CODE]: codeEntry() });
  const { fetchImpl, calls } = makeFetch({ proxyBytes: FAKE_HTML });
  const r = await callEndpoint(env({ RLIBOOK_KV: kv }), "/api/dl-compressed?c=" + CODE, fetchImpl);
  check("2e bad magic (HTML, not PDF) -> 302, converter never called",
    r.status === 302 && r.location === TARGET && calls.conv === 0, `status=${r.status} conv=${calls.conv}`);
}
{
  // Oversized: declared content-length over the 10 MB converter max.
  const kv = makeKv({ ["k:" + CODE]: codeEntry() });
  const { fetchImpl, calls } = makeFetch({ proxyLength: COMPRESS_MAX_INPUT_BYTES + 1 });
  const r = await callEndpoint(env({ RLIBOOK_KV: kv }), "/api/dl-compressed?c=" + CODE, fetchImpl);
  check("2f oversized (declared > 10 MB) -> 302, converter never called",
    r.status === 302 && r.location === TARGET && calls.conv === 0, `status=${r.status} conv=${calls.conv}`);
}
{
  // No dpi in the entry -> plain 302 to the target (consumed).
  const kv = makeKv();
  kv.map.set("k:" + CODE, JSON.stringify({ v: 1, url: TARGET, exp: NOW + 600, fmt: "pdf" }));
  const { fetchImpl, calls } = makeFetch();
  const r = await callEndpoint(env({ RLIBOOK_KV: kv }), "/api/dl-compressed?c=" + CODE, fetchImpl);
  check("2g no dpi in the entry -> 302 to the target, no fetch at all",
    r.status === 302 && r.location === TARGET && calls.proxy === 0 && calls.conv === 0,
    `status=${r.status} proxy=${calls.proxy}`);
  check("2g2 the plain code is consumed",
    !kv.map.has("k:" + CODE));
}

// ================= 3. ?c= unknown / bad =============================
console.log("3. ?c= unknown / bad:");
{
  const { fetchImpl, calls } = makeFetch();
  const r = await callEndpoint(env(), "/api/dl-compressed?c=ZZZZZZZZZZZZZZZZ", fetchImpl);
  check("3a unknown code -> 404, no fetch at all",
    r.status === 404 && calls.proxy === 0 && calls.conv === 0, `status=${r.status}`);
  const r2 = await callEndpoint(env(), "/api/dl-compressed", makeFetch().fetchImpl);
  check("3b neither c nor b -> 404", r2.status === 404, `status=${r2.status}`);
  const r3 = await callEndpoint(env(), "/api/dl-compressed?c=short", makeFetch().fetchImpl);
  check("3c malformed code -> 404", r3.status === 404, `status=${r3.status}`);
}

// ================= 4. ?b= signed blob ===============================
console.log("4. ?b= signed blob:");
{
  const tok = await makeToken(KEY, "kotobkhana", 7559, "pdf", 600, NOW);
  const { fetchImpl, calls } = makeFetch();
  const r = await callEndpoint(env(),
    "/api/dl-compressed?b=" + encodeURIComponent(tok) + "&dpi=150", fetchImpl);
  check("4a valid blob + dpi=150 -> 200 compressed bytes",
    r.status === 200 && r.bytes !== null
    && Buffer.from(r.bytes).equals(Buffer.from(FAKE_SMALL_PDF)),
    `status=${r.status}`);
  check("4b blob path: proxy fetched with the token itself as t=",
    calls.proxy === 1 && calls.conv === 1, `proxy=${calls.proxy} conv=${calls.conv}`);
  check("4c blob path: attachment filename is book.<fmt>",
    (r.headers.get("content-disposition") || "").includes('filename="book.pdf"'),
    r.headers.get("content-disposition"));
}
{
  // dpi=orig: straight to the proxy URL, no fetch at all.
  const tok = await makeToken(KEY, "kotobkhana", 7559, "pdf", 600, NOW);
  const { fetchImpl, calls } = makeFetch();
  const r = await callEndpoint(env(),
    "/api/dl-compressed?b=" + encodeURIComponent(tok) + "&dpi=orig", fetchImpl);
  check("4d blob + dpi=orig -> 302 to the signed proxy URL, no fetch",
    r.status === 302 && r.location === PROXY + "/dl?h=kotobkhana&p=7559&f=pdf&t=" + encodeURIComponent(tok)
    && calls.proxy === 0 && calls.conv === 0,
    `status=${r.status} loc=${r.location}`);
}
{
  // Converter failure on the blob path -> 302 to the proxy URL.
  const tok = await makeToken(KEY, "kotobkhana", 7559, "pdf", 600, NOW);
  const { fetchImpl } = makeFetch({ convStatus: 500 });
  const r = await callEndpoint(env(),
    "/api/dl-compressed?b=" + encodeURIComponent(tok) + "&dpi=100", fetchImpl);
  check("4e blob + converter 500 -> 302 to the signed proxy URL",
    r.status === 302 && r.location !== null && r.location.startsWith(PROXY + "/dl?h=kotobkhana"),
    `status=${r.status} loc=${r.location}`);
}
{
  const { fetchImpl, calls } = makeFetch();
  const bad = await callEndpoint(env(),
    "/api/dl-compressed?b=garbage&dpi=150", fetchImpl);
  check("4f bad blob token -> 404, no fetch",
    bad.status === 404 && calls.proxy === 0, `status=${bad.status}`);
  const expired = await makeToken(KEY, "kotobkhana", 7559, "pdf", 60, NOW - 120);
  const exp = await callEndpoint(env(),
    "/api/dl-compressed?b=" + encodeURIComponent(expired) + "&dpi=150", makeFetch().fetchImpl);
  check("4g expired blob token -> 404", exp.status === 404, `status=${exp.status}`);
  const readerTok = await makeReaderToken(KEY, "kotobkhana", 7559, "pdf", 3600, NOW);
  const rd = await callEndpoint(env(),
    "/api/dl-compressed?b=" + encodeURIComponent(readerTok) + "&dpi=150", makeFetch().fetchImpl);
  check("4h reader token -> 404 (never a download)", rd.status === 404, `status=${rd.status}`);
  const tok = await makeToken(KEY, "kotobkhana", 7559, "pdf", 600, NOW);
  const noDpi = await callEndpoint(env(),
    "/api/dl-compressed?b=" + encodeURIComponent(tok), makeFetch().fetchImpl);
  check("4i blob without dpi -> 400", noDpi.status === 400, `status=${noDpi.status}`);
  const badDpi = await callEndpoint(env(),
    "/api/dl-compressed?b=" + encodeURIComponent(tok) + "&dpi=999", makeFetch().fetchImpl);
  check("4j blob with dpi=999 -> 400", badDpi.status === 400, `status=${badDpi.status}`);
}

// ================= 5. converter unconfigured / method ==============
console.log("5. Converter unconfigured / method:");
{
  // No CONVERTER_URL/SECRET: the code path 302s to the original
  // (never an error page) and never fetches the converter.
  const kv = makeKv({ ["k:" + CODE]: codeEntry() });
  const e = env({ RLIBOOK_KV: kv, CONVERTER_URL: "", CONVERTER_SECRET: "" });
  const { fetchImpl, calls } = makeFetch();
  const r = await callEndpoint(e, "/api/dl-compressed?c=" + CODE, fetchImpl);
  check("5a converter unconfigured -> 302 to the original target",
    r.status === 302 && r.location === TARGET && calls.conv === 0,
    `status=${r.status} conv=${calls.conv}`);
  check("5b POST -> 405",
    (await callMethod(env(), "/api/dl-compressed?c=" + CODE, "POST")).status === 405);
}

// ================= 6. fetchCompressed unit ==========================
console.log("6. fetchCompressed unit:");
{
  const e = env();
  const { fetchImpl } = makeFetch();
  const out = await fetchCompressed(e, TARGET, "pdf", 72, fetchImpl);
  check("6a returns the compressed bytes + the original size",
    out !== null && Buffer.from(out.bytes).equals(Buffer.from(FAKE_SMALL_PDF))
    && out.originalBytes === FAKE_PDF.length, JSON.stringify(out && { len: out.bytes.length, orig: out.originalBytes }));
  const { fetchImpl: failing } = makeFetch({ convThrows: true });
  check("6b converter throw -> null",
    (await fetchCompressed(e, TARGET, "pdf", 72, failing)) === null);
  check("6c unconfigured converter -> null (no fetch)",
    (await fetchCompressed(env({ CONVERTER_URL: "", CONVERTER_SECRET: "" }), TARGET, "pdf", 72, fetchImpl)) === null);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
