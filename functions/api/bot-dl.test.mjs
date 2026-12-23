// Test for the Bot API download path (functions/api/bot-dl.js)
// + its use from /api/opds-dl (KOReader), 2026-12-15.
// Standalone Node script — run from the repo root:
//   node functions/api/bot-dl.test.mjs
// No network (fetch is mocked), no production KV/D1, no deploy.
// The signing key + bot token below are FAKE test data.
//
// Pins:
//   1. Cache hit + <=20MiB: bytes stream from api.telegram.org,
//      the proxy is never called; filename from D1 title/author.
//   2. Range via Bot API: forwarded, 206 + content-range pass.
//   3. Over 20MiB / no cache / getFile failure: proxy fallback,
//      Range forwarded, 206 + content-range + accept-ranges.
//   4. Proxy dead (throw) / 5xx / unconfigured with no Bot API
//      path: explicit degraded 503 (Arabic + English + bot link).
//   5. Bad token -> 403; hidden book -> 403; POST -> 405.
//   6. opds-dl: Bot API first, Range passthrough, degraded 503
//      instead of proxy_fetch_failed — still one GET, no 302.

import { makeToken, makeOpdsDlToken } from "./dl-token.js";
import { onRequest, fetchBookUpstream, BOT_API_MAX_BYTES } from "./bot-dl.js";
import { onRequest as opdsOnRequest } from "./opds-dl.js";

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log("  PASS " + name); }
  else { fail++; console.log("  FAIL " + name + (extra ? " — " + extra : "")); }
}

const KEY = "test-signing-key-32-bytes-long!!";
const PROXY = "https://proxy.test";
const BOT = "123456:fake-test-bot-token";
const BOOK = "PK\u0003\u0004EPUB-BYTES-0123456789PK\u0005\u0006" + "\u0000".repeat(18);

function makeKv(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    async get(key, type) {
      const v = map.get(key);
      if (v === undefined) return null;
      if (type === "json") { try { return JSON.parse(v); } catch { return null; } }
      return v;
    },
    async put(key, value) { map.set(key, String(value)); },
    async delete(key) { map.delete(key); },
  };
}

function makeDb(rows) {
  return {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() {
              return rows.find((r) =>
                (sql.includes("WHERE id = ?") && r.id === args[0])
                || (sql.includes("WHERE url = ?") && r.url === args[0])) || null;
            },
          };
        },
      };
    },
  };
}

const D1_ROWS = [
  { id: 1042, title: "Dune", author: "Frank Herbert", url: "https://t.me/somechannel/50042", ext: "epub", kind: "channel" },
];

function env(over = {}) {
  return {
    PROXY_SIGNING_KEY: KEY,
    PROXY_BASE_URL: PROXY,
    TELEGRAM_BOT_TOKEN: BOT,
    RLIBOOK_KV: makeKv({ "tgfile2:somechannel:50042:epub": "FILEID123" }),
    TG_D1: makeDb(D1_ROWS),
    ...over,
  };
}

// Mock fetch: Bot API getFile + file download + proxy, with knobs.
function makeFetch(opts = {}) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, headers: init.headers || {} });
    if (u.includes("/getFile")) {
      if (opts.getFileFail) return new Response("no", { status: 400 });
      return Response.json({
        ok: true,
        result: {
          file_path: "documents/file_1.epub",
          file_size: opts.fileSize ?? BOOK.length,
        },
      });
    }
    if (u.includes("api.telegram.org/file/")) {
      if (opts.botDlFail) return new Response("no", { status: 500 });
      const range = (init.headers || {}).range;
      if (range) {
        return new Response(BOOK.slice(0, 4), {
          status: 206,
          headers: {
            "content-length": "4",
            "content-range": `bytes 0-3/${BOOK.length}`,
          },
        });
      }
      return new Response(BOOK, { status: 200, headers: { "content-length": String(BOOK.length) } });
    }
    if (u.startsWith(PROXY)) {
      if (opts.proxyThrow) throw new Error("network down");
      if (opts.proxyStatus) return new Response("boom", { status: opts.proxyStatus });
      const range = (init.headers || {}).range;
      if (range) {
        return new Response(BOOK.slice(0, 4), {
          status: 206,
          headers: {
            "content-length": "4",
            "content-range": `bytes 0-3/${BOOK.length}`,
            "accept-ranges": "bytes",
          },
        });
      }
      return new Response(BOOK, { status: 200, headers: { "content-length": String(BOOK.length) } });
    }
    throw new Error("unexpected fetch: " + u);
  };
  impl.calls = calls;
  return impl;
}

async function withFetch(impl, fn) {
  const saved = globalThis.fetch;
  globalThis.fetch = impl;
  try { return await fn(); } finally { globalThis.fetch = saved; }
}

async function botDl(e, headers = {}, token) {
  const t = token ?? await makeToken(KEY, "somechannel", 50042, "epub", 600, Math.floor(Date.now() / 1000));
  return onRequest({
    request: new Request("https://rlibook.tech/api/bot-dl?t=" + encodeURIComponent(t), { headers }),
    env: e,
  });
}

console.log("1. Bot API cache hit:");
{
  const f = makeFetch();
  const res = await withFetch(f, () => botDl(env()));
  check("1a 200 + book bytes", res.status === 200 && (await res.text()) === BOOK);
  check("1b proxy never called", !f.calls.some((c) => c.url.startsWith(PROXY)),
    JSON.stringify(f.calls.map((c) => c.url.split("/")[2])));
  check("1c filename from D1 title/author",
    (res.headers.get("content-disposition") || "").includes("[RliBook] dune - frank-herbert.epub"),
    res.headers.get("content-disposition"));
  check("1d accept-ranges bytes", res.headers.get("accept-ranges") === "bytes");
  check("1e x-rlibook-via bot", res.headers.get("x-rlibook-via") === "bot");
}

console.log("2. Range via Bot API:");
{
  const f = makeFetch();
  const res = await withFetch(f, () => botDl(env(), { range: "bytes=0-3" }));
  check("2a 206 + partial bytes", res.status === 206 && (await res.text()) === BOOK.slice(0, 4));
  check("2b content-range passes", res.headers.get("content-range") === `bytes 0-3/${BOOK.length}`);
  check("2c range forwarded to Bot API",
    f.calls.some((c) => c.url.includes("api.telegram.org/file/") && c.headers.range === "bytes=0-3"));
}

console.log("3. Proxy fallback (over limit / no cache / getFile fail):");
{
  const f = makeFetch({ fileSize: BOT_API_MAX_BYTES + 1 });
  const res = await withFetch(f, () => botDl(env(), { range: "bytes=0-3" }));
  check("3a over 20MiB -> proxy 206", res.status === 206
    && f.calls.some((c) => c.url.startsWith(PROXY) && c.headers.range === "bytes=0-3"));
  check("3b content-range + accept-ranges pass",
    res.headers.get("content-range") === `bytes 0-3/${BOOK.length}`
    && res.headers.get("accept-ranges") === "bytes");

  const f2 = makeFetch();
  const res2 = await withFetch(f2, () => botDl(env({ RLIBOOK_KV: makeKv() })));
  check("3c no cache -> proxy 200, no getFile",
    res2.status === 200 && !f2.calls.some((c) => c.url.includes("getFile")));

  const f3 = makeFetch({ getFileFail: true });
  const res3 = await withFetch(f3, () => botDl(env()));
  check("3d getFile failure -> proxy 200",
    res3.status === 200 && f3.calls.some((c) => c.url.startsWith(PROXY)));

  const f4 = makeFetch();
  const res4 = await withFetch(f4, () => botDl(env({ TELEGRAM_BOT_TOKEN: "" })));
  check("3e no bot token -> proxy 200, via proxy",
    res4.status === 200 && res4.headers.get("x-rlibook-via") === "proxy");
}

console.log("4. Degraded 503 (proxy dead / 5xx / unconfigured):");
for (const [name, e, fopts] of [
  ["4a proxy unreachable", env({ RLIBOOK_KV: makeKv() }), { proxyThrow: true }],
  ["4b proxy 502", env({ RLIBOOK_KV: makeKv() }), { proxyStatus: 502 }],
  ["4c proxy unconfigured, no cache", env({ RLIBOOK_KV: makeKv(), PROXY_BASE_URL: "" }), {}],
]) {
  const f = makeFetch(fopts);
  const res = await withFetch(f, () => botDl(e));
  const body = await res.text();
  check(name + " -> 503 degraded text", res.status === 503
    && body.includes("متوقف مؤقتًا") && body.includes("temporarily unavailable")
    && body.includes("https://t.me/RliBook_bot"), res.status + " " + body.slice(0, 60));
}
{
  // Cache hit still serves with the proxy unconfigured/dead.
  const f = makeFetch({ proxyThrow: true });
  const res = await withFetch(f, () => botDl(env({ PROXY_BASE_URL: "" })));
  check("4d cache hit serves without proxy config", res.status === 200);
  const up = await withFetch(makeFetch({ proxyStatus: 404 }), () =>
    fetchBookUpstream(env({ RLIBOOK_KV: makeKv() }),
      { handle: "somechannel", postId: 50042, fmt: "epub", signingKey: KEY, range: null }));
  check("4e proxy 404 stays 404 (not degraded)", up.ok === false && up.status === 404 && !up.degraded);
}

console.log("5. Gates:");
{
  const res = await botDl(env(), {}, "v1.bad.token");
  check("5a bad token -> 403", res.status === 403);
  const kv = makeKv({
    "tgfile2:somechannel:50042:epub": "FILEID123",
    "hidden:somechannel:50042": "1",
  });
  const res2 = await withFetch(makeFetch(), () => botDl(env({ RLIBOOK_KV: kv })));
  check("5b hidden -> 403", res2.status === 403);
  const t = await makeToken(KEY, "somechannel", 50042, "epub", 600, Math.floor(Date.now() / 1000));
  const res3 = await onRequest({
    request: new Request("https://rlibook.tech/api/bot-dl?t=" + encodeURIComponent(t), { method: "POST" }),
    env: env(),
  });
  check("5c POST -> 405", res3.status === 405);
}

console.log("6. opds-dl (KOReader) shared upstream:");
async function opdsDl(e, headers = {}) {
  const t = await makeOpdsDlToken(KEY, 1042, "epub", 600, Math.floor(Date.now() / 1000));
  return opdsOnRequest({
    request: new Request(
      "https://rlibook.tech/api/opds-dl?id=1042&f=epub&t=" + encodeURIComponent(t),
      { headers: { "cf-connecting-ip": "9.9.9.9", ...headers } }),
    env: e,
  });
}
{
  const f = makeFetch();
  const res = await withFetch(f, () => opdsDl(env()));
  check("6a Bot API first: 200 bytes, proxy untouched, no redirect",
    res.status === 200 && (await res.text()) === BOOK
    && !f.calls.some((c) => c.url.startsWith(PROXY)));
  check("6b accept-ranges bytes (was none)", res.headers.get("accept-ranges") === "bytes");

  const f2 = makeFetch({ fileSize: BOT_API_MAX_BYTES + 1 });
  const res2 = await withFetch(f2, () => opdsDl(env(), { range: "bytes=0-3" }));
  check("6c over limit: Range forwarded to proxy, 206 back",
    res2.status === 206 && res2.headers.get("content-range") === `bytes 0-3/${BOOK.length}`
    && f2.calls.some((c) => c.url.startsWith(PROXY) && c.headers.range === "bytes=0-3"));

  const f3 = makeFetch({ proxyThrow: true });
  const res3 = await withFetch(f3, () => opdsDl(env({ RLIBOOK_KV: makeKv() })));
  const body3 = await res3.text();
  check("6d proxy dead -> degraded 503 text (not proxy_fetch_failed)",
    res3.status === 503 && body3.includes("https://t.me/RliBook_bot")
    && !body3.includes("proxy_fetch_failed"), res3.status + " " + body3.slice(0, 60));
}

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
