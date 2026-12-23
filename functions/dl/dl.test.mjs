// Test for the opaque download proxy (functions/dl/[token].js).
// Standalone Node script — run from the repo root:
//   node functions/dl/dl.test.mjs
// Landing OG = book title only (no channel / source domain);
// go=1 streams external files through our domain; unknown or
// expired tokens get the neutral 404. No network (fetch stubbed).
import { onRequest, scrubIdentity, extUrlAllowed, bookHeadOk, parseWsExportUrl } from "./[token].js";
import { resolveDlProxy, dlProxyParams } from "../api/dl-token.js";

let passed = 0, failed = 0;
function check(name, cond) {
  if (cond) { passed++; } else { failed++; console.error("FAIL:", name); }
}
const TOKEN = "0123456789abcdef0123456789abcdef";
const envWith = (pick) => ({
  RLIBOOK_KV: { get: async (key) => (key === "dlp:" + TOKEN ? pick : null) },
});
const req = (path) => new Request("https://rlibook.tech" + path);

// 1. Telegram landing: OG title only, no handle anywhere.
{
  const env = envWith({ kind: "tg", handle: "secretchan", postId: "777", format: "epub", title: "كتاب الاختبار" });
  const res = await onRequest({ request: req("/dl/" + TOKEN), env, params: { token: TOKEN } });
  const html = await res.text();
  check("tg landing 200", res.status === 200);
  check("og title is the book", html.includes('property="og:title" content="كتاب الاختبار — RliBook"'));
  check("no channel handle", !html.includes("secretchan"));
  check("no h= identity", !html.includes("?h=") && !html.includes("&h="));
  check("go button is the proxy", html.includes("/dl/" + TOKEN + "?go=1"));
}
// 2. External landing hides the source domain.
{
  const env = envWith({ kind: "ext", url: "https://archive.org/download/x/x.epub", format: "epub", title: "Pride" });
  const res = await onRequest({ request: req("/dl/" + TOKEN), env, params: { token: TOKEN } });
  const html = await res.text();
  check("ext landing hides domain", !html.includes("archive.org") && html.includes("Pride"));
}
// 3. Unknown / malformed token = neutral 404, generic OG.
for (const token of [TOKEN, "nope", ""]) {
  const res = await onRequest({ request: req("/dl/" + token), env: envWith(null), params: { token } });
  const html = await res.text();
  check("expired 404 " + JSON.stringify(token), res.status === 404
    && html.includes('property="og:title" content="RliBook"'));
}
// 4. External go=1 streams through our domain, title filename.
{
  const env = envWith({ kind: "ext", url: "https://archive.org/download/x/x.epub", format: "epub", title: "Pride and Prejudice" });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    check("upstream is the source (server-side only)", url === "https://archive.org/download/x/x.epub");
    return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]), { status: 200, headers: { "content-type": "application/epub+zip", "content-length": "7" } });
  };
  try {
    const res = await onRequest({ request: req("/dl/" + TOKEN + "?go=1"), env, params: { token: TOKEN } });
    const buf = new Uint8Array(await res.arrayBuffer());
    check("ext go 200 + bytes", res.status === 200 && buf.length === 7 && buf[0] === 0x50 && buf[1] === 0x4b);
    check("title filename", (res.headers.get("content-disposition") || "").includes("Pride%20and%20Prejudice.epub"));
    check("no source in headers", !JSON.stringify([...res.headers.entries()]).includes("archive.org"));
  } finally { globalThis.fetch = realFetch; }
}
// 5. scrubIdentity + extUrlAllowed + dlProxyParams.
{
  const out = scrubIdentity(
    '<a href="/read?lib=tg&amp;h=secretchan&amp;p=777&amp;f=epub">x</a>'
    + '<a href="/kindle/get?lib=tg&h=secretchan&p=777&dpi=150">y</a>',
    { kind: "tg", handle: "secretchan", postId: "777" }, TOKEN);
  check("scrub removes handle", !out.includes("secretchan") && out.includes("dlp=" + TOKEN));
  check("extUrlAllowed https public", extUrlAllowed("https://archive.org/x.epub") === true);
  check("extUrlAllowed blocks http/private/localhost/creds",
    !extUrlAllowed("http://archive.org/x") && !extUrlAllowed("https://127.0.0.1/x")
    && !extUrlAllowed("https://192.168.1.1/x") && !extUrlAllowed("https://localhost/x")
    && !extUrlAllowed("https://user:pass@example.com/x"));
  const env = envWith({ kind: "tg", handle: "secretchan", postId: "777", format: "pdf", title: "T" });
  const out2 = await dlProxyParams(env, new URLSearchParams("lib=tg&dlp=" + TOKEN + "&ticket=abc"));
  check("dlProxyParams resolves server-side", out2.get("h") === "secretchan" && out2.get("p") === "777"
    && out2.get("f") === "pdf" && out2.get("dlp") === null && out2.get("ticket") === "abc");
  const p = new URLSearchParams("lib=tg&h=chan&p=1");
  check("no dlp = unchanged", (await dlProxyParams(envWith(null), p)) === p);
  check("expired dlp = null", (await dlProxyParams(envWith(null), new URLSearchParams("dlp=" + TOKEN))) === null);
  check("bad pick rejected", (await resolveDlProxy(envWith({ kind: "tg", handle: "bad handle!", postId: "1" }), TOKEN)) === null);
}
// 6. Content gate (2026-12-23): a bot-check HTML page is never
// streamed as a book; Wikisource picks generate via the API.
{
  const anubis = new TextEncoder().encode("<!DOCTYPE html><html><head><title>Making sure you're not a bot!</title></head></html>");
  check("bookHeadOk rejects bot-check as epub", bookHeadOk(anubis, "epub", "text/html") === false);
  check("bookHeadOk accepts PK epub / %PDF pdf",
    bookHeadOk(new Uint8Array([0x50,0x4b,0x03,0x04]), "epub") === true
    && bookHeadOk(new TextEncoder().encode("%PDF-1.7"), "pdf") === true
    && bookHeadOk(new TextEncoder().encode("fake"), "epub") === false);
  const env = envWith({ kind: "ext", url: "https://example.com/book.epub", format: "epub", title: "كتاب" });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(anubis, { status: 200, headers: { "content-type": "text/html" } });
  try {
    const res = await onRequest({ request: req("/dl/" + TOKEN + "?go=1"), env, params: { token: TOKEN } });
    const html = await res.text();
    check("bot-check upstream = honest 502 page, no attachment",
      res.status === 502 && html.includes("لم يعطنا ملف كتاب صالحاً")
      && !(res.headers.get("content-disposition") || "").includes("attachment"));
  } finally { globalThis.fetch = realFetch; }
}
{
  const wsUrl = "https://ws-export.wmcloud.org/?format=epub&lang=ar&page=" + encodeURIComponent("يا_ساكني_مصر");
  check("parseWsExportUrl", parseWsExportUrl(wsUrl)?.lang === "ar" && parseWsExportUrl("https://example.com/x.epub") === null);
  const env = envWith({ kind: "ext", url: wsUrl, format: "epub", title: "يا ساكني مصر" });
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    return new Response(JSON.stringify({ parse: {
      title: "يا ساكني مصر لا والله ما لكم",
      wikitext: "{{ترويسة\n|مؤلف=عماد الدين الأصبهاني\n}}",
      text: "<p>شوقي الذي لذعت قلبي لواعجه — نص القصيدة هنا كاملاً.</p>",
    } }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const res = await onRequest({ request: req("/dl/" + TOKEN + "?go=1"), env, params: { token: TOKEN } });
    const buf = new Uint8Array(await res.arrayBuffer());
    check("wikisource go=1 generates a real EPUB (PK, mimetype first)",
      res.status === 200 && buf[0] === 0x50 && buf[1] === 0x4b
      && new TextDecoder().decode(buf.subarray(30, 38)) === "mimetype"
      && (res.headers.get("content-type") || "").includes("epub"));
    check("ws-export never fetched", seen.length === 1 && seen[0].includes("ar.wikisource.org/w/api.php"));
  } finally { globalThis.fetch = realFetch; }
}
console.log(`dl.test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
