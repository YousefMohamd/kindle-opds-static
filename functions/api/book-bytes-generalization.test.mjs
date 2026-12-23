// Corrupt-file generalization audit (2026-12-23): synthetic
// HTML/XML/JSON error pages, truncated files and wrong-magic
// bytes against the site validators + streaming peek +
// converter-output gate. Standalone: node functions/api/book-bytes-generalization.test.mjs
import {
  bookHeadOk,
  compressBookBytes,
  magicBytesOk,
  peekValidatedStream,
} from "./send-to-kindle.js";
import { bookHeadOk as dlBookHeadOk } from "../dl/[token].js";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${extra ? " — " + extra : ""}`); }
}
const enc = new TextEncoder();
const HTML = enc.encode('<!DOCTYPE html><html><head><title>Making sure you\'re not a bot!</title></head><body>check</body></html>');
const XML_ERROR = enc.encode('<?xml version="1.0"?><Error><Code>AccessDenied</Code></Error>');
const JSON_ERROR = enc.encode('{"error":"not_found"}');
const EOCD = [0x50, 0x4b, 0x05, 0x06, ...new Array(18).fill(0)];
const EPUB = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, ...EOCD]);
const TRUNC_EPUB = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
const PDF = enc.encode("%PDF-1.7\nbook\n%%EOF");
const TRUNC_PDF = enc.encode("%PDF-1.7\npartial stream");
const MOBI = (() => { const b = new Uint8Array(128); b.set(enc.encode("BOOKMOBI"), 60); return b; })();
const DOC = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3, 4]);

for (const [name, bytes, fmt, ctype] of [
  ["html as epub", HTML, "epub", "text/html"],
  ["html as pdf (lying ctype)", HTML, "pdf", "application/pdf"],
  ["html as txt", HTML, "txt", "text/plain"],
  ["xml error as txt", XML_ERROR, "txt", "application/xml"],
  ["json error as txt", JSON_ERROR, "txt", "application/json"],
  ["json error as docx", JSON_ERROR, "docx", "application/json"],
  ["truncated epub", TRUNC_EPUB, "epub", "application/epub+zip"],
  ["truncated pdf", TRUNC_PDF, "pdf", "application/pdf"],
  ["epub as mobi", EPUB, "mobi", "application/octet-stream"],
  ["json as kfx", JSON_ERROR, "kfx", "application/json"],
]) {
  check(`magicBytesOk rejects ${name}`, magicBytesOk(bytes, fmt, ctype) === false);
  // Head-only streaming checks cannot see a truncated tail;
  // short complete bodies get the full check in peekValidatedStream.
  if (!name.startsWith("truncated")) {
    check(`bookHeadOk rejects ${name}`, bookHeadOk(bytes, fmt, ctype) === false);
    check(`dl bookHeadOk rejects ${name}`, dlBookHeadOk(bytes, fmt, ctype) === false);
  }
}
for (const [name, bytes, fmt] of [
  ["epub", EPUB, "epub"], ["pdf", PDF, "pdf"], ["mobi", MOBI, "azw3"],
  ["doc", DOC, "doc"], ["txt", enc.encode("chapter one"), "txt"],
]) {
  check(`magicBytesOk accepts real ${name}`, magicBytesOk(bytes, fmt, "application/octet-stream") === true);
}

// Streaming peek: HTML upstream refused, valid EPUB streams whole.
{
  const bad = await peekValidatedStream(
    new Response(HTML, { status: 200, headers: { "content-type": "text/html" } }),
    "epub", "text/html");
  check("peek refuses HTML stream as epub", bad.ok === false);
  const good = await peekValidatedStream(
    new Response(EPUB, { status: 200, headers: { "content-type": "application/epub+zip" } }),
    "epub", "application/epub+zip");
  check("peek accepts valid epub", good.ok === true);
  if (good.ok) {
    const out = new Uint8Array(await new Response(good.body).arrayBuffer());
    check("peeked bytes unchanged", out.length === EPUB.length && out[0] === 0x50);
  }
  const trunc = await peekValidatedStream(
    new Response(TRUNC_EPUB, { status: 200 }), "epub", "application/epub+zip");
  check("peek refuses short truncated epub (full check)", trunc.ok === false);
}

// Converter output gate: HTML error page from /compress -> null
// (caller falls back to the original book).
{
  const env = { CONVERTER_URL: "https://converter.test", CONVERTER_SECRET: "x" };
  const htmlFetch = async () => new Response(HTML, { status: 200 });
  check("compress HTML output rejected",
    (await compressBookBytes(env, PDF, "application/pdf", 150, htmlFetch)) === null);
  const okFetch = async () => new Response(PDF, { status: 200 });
  const out = await compressBookBytes(env, PDF, "application/pdf", 150, okFetch);
  check("compress valid PDF output accepted", !!out && out.length === PDF.length);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
