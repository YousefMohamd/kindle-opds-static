// Cloudflare Pages Function: opaque download proxy (2026-12-15 —
// source-leak closure). Route: GET /dl/<token>
//
// The bot's download button used to carry the source identity:
// Telegram books linked /kindle/get?lib=tg&h=<channel>&p=<post>
// (long-press in Telegram reveals the channel handle) and external
// books linked the raw source file URL (long-press reveals the
// source domain). Now the button is /dl/<token> — 128 random bits,
// no payload. The pick rides in the shared KV under dlp:<token>
// (24 h TTL, written by the bot) and is resolved HERE, server-side:
//
//   GET /dl/<token>        -> landing page. Open Graph carries the
//                             BOOK TITLE only (no channel, no
//                             source domain) so even a shared link
//                             preview reveals nothing about source.
//   GET /dl/<token>?go=1   -> Telegram book: the gated delivery
//                             page (functions/kindle/get.js) rendered
//                             internally; its secondary links keep
//                             the dlp token form (bookQuery), and
//                             any h=/p= identity is scrubbed from
//                             the HTML before it leaves.
//                             External book: the file streams
//                             through OUR domain (fetch follows
//                             redirects server-side; the browser
//                             never sees the source URL/host).
//   unknown/expired token  -> neutral 404, generic OG, no source.
//
// The download budget is unchanged: Telegram books still mint via
// kindle/get (5/day caps, hidden gate); external books stay free
// and unlimited, exactly as the titled button was before.

import { resolveDlProxy, DL_PROXY_TOKEN_RE, isHiddenBook } from "../api/dl-token.js";
import { onRequest as kindleGetOnRequest } from "../kindle/get.js";

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const CSS = "body{font-family:system-ui,Tahoma,sans-serif;max-width:640px;"
  + "margin:0 auto;padding:1rem;line-height:1.7;color:#1c1c1c;background:#fdfdf8}"
  + "h1{font-size:1.4rem}.btn{display:inline-block;padding:.6rem 1.2rem;"
  + "margin:.6rem 0;border-radius:6px;background:#0b5cad;color:#fff;"
  + "text-decoration:none;font-weight:600}.note{color:#555;font-size:.9rem}";

/** Landing / expired page. OG = book title only, never source. */
export function dlPage(title, bodyHtml, status = 200) {
  const ogTitle = title ? title + " — RliBook" : "RliBook";
  return new Response("<!DOCTYPE html>\n<html lang=\"ar\" dir=\"rtl\">\n<head>\n"
    + "<meta charset=\"utf-8\">\n"
    + "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n"
    + "<meta name=\"robots\" content=\"noindex,nofollow\">\n"
    + "<meta property=\"og:type\" content=\"website\">\n"
    + "<meta property=\"og:site_name\" content=\"RliBook\">\n"
    + "<meta property=\"og:title\" content=\"" + esc(ogTitle) + "\">\n"
    + "<meta property=\"og:description\" content=\"تنزيل الكتاب من RliBook\">\n"
    + "<title>" + esc(ogTitle) + "</title>\n"
    + "<style>" + CSS + "</style>\n</head>\n<body>\n"
    + "<h1>RliBook</h1>\n" + bodyHtml + "\n</body></html>", {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

function expiredPage() {
  return dlPage("", "<p>انتهت صلاحية هذا الرابط — اطلب الكتاب مجدداً من البوت أو ابحث عنه في الموقع.</p>\n"
    + "<p><a href=\"/\">← الرئيسية</a></p>", 404);
}

/** Scrub any h=<handle>&p=<post> identity from rendered HTML,
 *  replacing it with the dlp token form the endpoints resolve. */
export function scrubIdentity(html, pick, token) {
  if (!pick || pick.kind !== "tg") return html;
  const enc = encodeURIComponent(pick.handle);
  return html
    .split("h=" + enc + "&amp;p=" + pick.postId).join("dlp=" + token)
    .split("h=" + enc + "&p=" + pick.postId).join("dlp=" + token)
    .split("h=" + pick.handle + "&amp;p=" + pick.postId).join("dlp=" + token)
    .split("h=" + pick.handle + "&p=" + pick.postId).join("dlp=" + token);
}

function safeDownloadName(title, format) {
  const base = String(title || "book").replace(/[\\/:*?"<>|]/g, " ").trim().slice(0, 120) || "book";
  const ext = /^[a-z0-9]{2,10}$/.test(format || "") ? format : "bin";
  return base + "." + ext;
}

/** SSRF guard for the external stream: https only, no credentials,
 *  no localhost / private-IP literal hosts. The URL comes from the
 *  bot's catalog stash, never from the request. */
export function extUrlAllowed(raw) {
  let u;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== "https:" || u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b] = host.split(".").map(Number);
    if (a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 169 && b === 254)) return false;
  }
  if (host.includes(":")) return false; // IPv6 literal
  return true;
}

// ---- content validation + Wikisource generation (2026-12-23) ----
// The corrupt-EPUB bug: ws-export answers our egress with an
// Anubis bot-check HTML page (HTTP 200), and this proxy streamed
// it as an .epub attachment. Now: (1) Wikisource picks are
// generated from the MediaWiki API on <lang>.wikisource.org
// (identified as RliBook; the bot check is never bypassed and
// ws-export is never fetched); (2) every other external file is
// peeked and CONTENT-VALIDATED before streaming — HTML is
// rejected always, EPUB needs PK\x03\x04, PDF needs %PDF,
// MOBI/AZW3 need BOOKMOBI at 60. Invalid = honest Arabic error
// page, never a corrupt attachment.
export function bookHeadOk(bytes, format, contentType) {
  if (!bytes || bytes.length === 0) return false;
  let i = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
  while (i < bytes.length && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) i++;
  const head = new TextDecoder("utf-8").decode(bytes.subarray(i, Math.min(bytes.length, i + 512))).toLowerCase();
  if (head.startsWith("<!doctype html") || head.startsWith("<html") || head.startsWith("<head")
    || head.includes("<!doctype html") || /<html[\s>]/.test(head)) return false;
  const fmt = String(format || "").toLowerCase();
  if (fmt === "epub" || fmt === "docx" || fmt === "cbz" || fmt === "zip") {
    return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
  }
  if (fmt === "pdf") {
    const limit = Math.min(bytes.length - 4, 1024);
    for (let j = 0; j <= limit; j++) {
      if (bytes[j] === 0x25 && bytes[j + 1] === 0x50 && bytes[j + 2] === 0x44 && bytes[j + 3] === 0x46) return true;
    }
    return false;
  }
  if (fmt === "mobi" || fmt === "azw" || fmt === "azw3" || fmt === "prc") {
    if (bytes.length < 68) return false;
    const tag = "BOOKMOBI";
    for (let j = 0; j < tag.length; j++) if (bytes[60 + j] !== tag.charCodeAt(j)) return false;
    return true;
  }
  if (fmt === "doc") {
    return bytes.length >= 4 && bytes[0] === 0xd0 && bytes[1] === 0xcf
      && bytes[2] === 0x11 && bytes[3] === 0xe0;
  }
  // txt / kfx / unknown (2026-12-23 audit parity with the bot):
  // a JSON/XML/HTML content-type is an error answer, not a book;
  // a binary container never starts with a JSON/XML head.
  if (/text\/html|application\/xhtml\+xml|application\/json|application\/xml|text\/xml/i.test(contentType || "")) return false;
  if (fmt !== "txt") {
    const head2 = new TextDecoder("utf-8")
      .decode(bytes.subarray(0, Math.min(bytes.length, 64))).trimStart().toLowerCase();
    if (head2.startsWith("{") || head2.startsWith("<?xml") || head2.startsWith("<error")) return false;
  }
  return true;
}

export function parseWsExportUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.hostname.toLowerCase() !== "ws-export.wmcloud.org") return null;
  if ((u.searchParams.get("format") || "epub").toLowerCase() !== "epub") return null;
  const lang = (u.searchParams.get("lang") || "").toLowerCase();
  const page = (u.searchParams.get("page") || "").trim();
  if (!/^[a-z-]{2,12}$/.test(lang) || !page || page.length > 500) return null;
  return { lang, page };
}

const NAMED_ENTITIES = {
  nbsp: "&#160;", mdash: "&#8212;", ndash: "&#8211;", hellip: "&#8230;",
  laquo: "&#171;", raquo: "&#187;", lsquo: "&#8216;", rsquo: "&#8217;",
  ldquo: "&#8220;", rdquo: "&#8221;", copy: "&#169;", deg: "&#176;",
  middot: "&#183;", bull: "&#8226;", dagger: "&#8224;", minus: "&#8722;",
  times: "&#215;", divide: "&#247;", plusmn: "&#177;", sup2: "&#178;",
  sup3: "&#179;", para: "&#182;", sect: "&#167;", euro: "&#8364;",
  larr: "&#8592;", rarr: "&#8594;", shy: "&#173;", ensp: "&#8194;",
  emsp: "&#8195;", thinsp: "&#8201;", zwnj: "&#8204;", zwj: "&#8205;",
  lrm: "&#8206;", rlm: "&#8207;",
};

function sanitizeWsHtml(html, lang) {
  const base = "https://" + lang + ".wikisource.org";
  let out = String(html)
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<span\b[^>]*class="[^"]*mw-editsection[^"]*"[^>]*>[\s\S]*?<\/span>/gi, "")
    .replace(/<img\b[^>]*>/gi, "")
    .replace(/<\/?(form|input|button|select|textarea|link|meta|source|audio|video|iframe|object|embed)\b[^>]*>/gi, "");
  out = out.replace(/href="(\/[^"]*)"/gi, 'href="' + base + '$1"');
  out = out.replace(/href="(\/\/[^"]*)"/gi, 'href="https:$1"');
  out = out.replace(/\s(?:style|onclick|onload|onerror|data-[a-z-]+)="[^"]*"/gi, "");
  out = out.replace(/<(br|hr)(\s[^>]*)?>/gi, "<$1/>");
  out = out.replace(/&(#\d+|#x[0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]+);/g, (m, name) => {
    if (name.startsWith("#")) return m;
    if (name === "amp" || name === "lt" || name === "gt" || name === "quot" || name === "apos") return m;
    return NAMED_ENTITIES[name] || " ";
  });
  out = out.replace(/&(?!(?:#\d+|#x[0-9a-fA-F]+|amp|lt|gt|quot|apos);)/g, "&amp;");
  return out.trim();
}

function stripTags(html) {
  return String(html).replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#160;/g, " ")
    .replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}

// Minimal stored (uncompressed) ZIP writer — Pages functions
// have no zip dependency, and stored entries are valid EPUB.
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
export function zipStored(entries) {
  const enc = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBytes = enc.encode(name);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 filename flag
    local.setUint16(8, 0, true); // stored
    local.setUint16(12, 0x21, true); // DOS date 1980-01-01
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, nameBytes.length, true);
    chunks.push(new Uint8Array(local.buffer), nameBytes, data);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint16(14, 0x21, true); // DOS date 1980-01-01
    cen.setUint32(16, crc, true);
    cen.setUint32(20, data.length, true);
    cen.setUint32(24, data.length, true);
    cen.setUint16(28, nameBytes.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of all) { out.set(c, at); at += c.length; }
  return out;
}

const RTL_LANGS = new Set(["ar", "fa", "ur", "he", "ps", "sd", "yi", "ckb"]);
function xhtmlPage(lang, title, body) {
  const dir = RTL_LANGS.has(lang) ? "rtl" : "ltr";
  return '<?xml version="1.0" encoding="utf-8"?>\n'
    + '<html xmlns="http://www.w3.org/1999/xhtml" lang="' + esc(lang) + '" xml:lang="' + esc(lang) + '" dir="' + dir + '">'
    + "<head><title>" + esc(title) + '</title><link rel="stylesheet" type="text/css" href="main.css"/></head>'
    + "<body>" + body + "</body></html>";
}

export function buildWikisourceEpub({ title, author, lang, chapters, sourceUrl }) {
  const enc = new TextEncoder();
  const dir = RTL_LANGS.has(lang) ? "rtl" : "ltr";
  const uid = "urn:rlibook:wikisource:" + lang + ":" + title;
  const files = chapters.map((_, i) => "c" + i + ".xhtml");
  const manifest = '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'
    + '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>'
    + '<item id="css" href="main.css" media-type="text/css"/>'
    + '<item id="titlepage" href="title.xhtml" media-type="application/xhtml+xml"/>'
    + files.map((f, i) => '<item id="ch' + i + '" href="' + f + '" media-type="application/xhtml+xml"/>').join("")
    + '<item id="about" href="about.xhtml" media-type="application/xhtml+xml"/>';
  const spine = '<itemref idref="titlepage"/>'
    + files.map((_, i) => '<itemref idref="ch' + i + '"/>').join("")
    + '<itemref idref="about"/>';
  const opf = '<?xml version="1.0" encoding="utf-8"?>\n'
    + '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">'
    + '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
    + '<dc:identifier id="bookid">' + esc(uid) + "</dc:identifier>"
    + "<dc:title>" + esc(title) + "</dc:title>"
    + (author ? "<dc:creator>" + esc(author) + "</dc:creator>" : "")
    + "<dc:language>" + esc(lang) + "</dc:language>"
    + "<dc:source>" + esc(sourceUrl) + "</dc:source>"
    + "<dc:rights>CC BY-SA / public domain — Wikisource</dc:rights>"
    + '<meta property="dcterms:modified">' + new Date().toISOString().replace(/\.\d+Z$/, "Z") + "</meta>"
    + "</metadata><manifest>" + manifest + "</manifest>"
    + '<spine toc="ncx" page-progression-direction="' + dir + '">' + spine + "</spine></package>";
  const nav = xhtmlPage(lang, title,
    '<nav epub:type="toc" xmlns:epub="http://www.idpf.org/2007/ops"><ol>'
    + chapters.map((c, i) => '<li><a href="' + files[i] + '">' + esc(c.title) + "</a></li>").join("")
    + "</ol></nav>");
  const ncx = '<?xml version="1.0" encoding="utf-8"?>\n'
    + '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">'
    + '<head><meta name="dtb:uid" content="' + esc(uid) + '"/></head>'
    + "<docTitle><text>" + esc(title) + "</text></docTitle><navMap>"
    + chapters.map((c, i) => '<navPoint id="np' + i + '" playOrder="' + (i + 1) + '"><navLabel><text>'
      + esc(c.title) + '</text></navLabel><content src="' + files[i] + '"/></navPoint>').join("")
    + "</navMap></ncx>";
  const container = '<?xml version="1.0" encoding="utf-8"?>\n'
    + '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
    + '<rootfiles><rootfile full-path="OPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>';
  const entries = [
    // mimetype FIRST, stored — the EPUB rule.
    ["mimetype", enc.encode("application/epub+zip")],
    ["META-INF/container.xml", enc.encode(container)],
    ["OPS/content.opf", enc.encode(opf)],
    ["OPS/toc.ncx", enc.encode(ncx)],
    ["OPS/nav.xhtml", enc.encode(nav)],
    ["OPS/title.xhtml", enc.encode(xhtmlPage(lang, title,
      '<div style="text-align:center"><h1>' + esc(title) + "</h1>"
      + (author ? "<p>" + esc(author) + "</p>" : "") + "</div>"))],
    ["OPS/main.css", enc.encode("body{font-family:serif;line-height:1.9;margin:5%}h1,h2,h3{text-align:center}a{color:inherit;text-decoration:none}")],
    ["OPS/about.xhtml", enc.encode(xhtmlPage(lang, title,
      "<p>" + esc(title) + (author ? " — " + esc(author) : "") + "</p>"
      + '<p>المصدر / Source: <a href="' + esc(sourceUrl) + '">' + esc(sourceUrl) + "</a></p>"
      + "<p>نص ويكي مصدر متاح برخصة CC BY-SA أو في الملكية العامة. Wikisource text, CC BY-SA / public domain. Generated by RliBook.</p>"))],
  ];
  chapters.forEach((c, i) => entries.push(["OPS/" + files[i], enc.encode(xhtmlPage(lang, c.title, c.html))]));
  return zipStored(entries);
}

/** Generate a Wikisource EPUB via the MediaWiki API. Null on
 *  any failure — the caller answers honestly, never streams a
 *  bot-check page. */
export async function fetchWikisourceEpub(lang, page, fallbackTitle) {
  const api = "https://" + lang + ".wikisource.org/w/api.php?action=parse"
    + "&prop=" + encodeURIComponent("text|wikitext|displaytitle")
    + "&format=json&formatversion=2&redirects=1&page=" + encodeURIComponent(page);
  let data;
  try {
    const res = await fetch(api, {
      headers: { "User-Agent": "RliBook/1.0 (+https://rlibook.tech)", Accept: "application/json" },
    });
    if (!res.ok) return null;
    data = await res.json();
  } catch { return null; }
  const parsed = data && data.parse;
  if (!parsed || typeof parsed.text !== "string" || !parsed.text) return null;
  const title = String(parsed.title || fallbackTitle || page.replace(/_/g, " ")).trim();
  let author = null;
  const am = /\|\s*(?:مؤلف|المؤلف|author)\s*=\s*([^\n|}]+)/i.exec(parsed.wikitext || "");
  if (am) {
    author = am[1].replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
      .replace(/\[\[([^\]]+)\]\]/g, "$1").replace(/'''?/g, "").trim() || null;
    if (author && author.length > 120) author = null;
  }
  const clean = sanitizeWsHtml(parsed.text, lang);
  if (stripTags(clean).length < 20) return null;
  const parts = clean.split(/(?=<h2[\s>])/i).filter((p) => stripTags(p).length > 0);
  const chapters = (parts.length ? parts : [clean]).map((part, i) => {
    const h = /<h2\b[^>]*>([\s\S]*?)<\/h2>/i.exec(part);
    return { title: (h && stripTags(h[1])) || (i === 0 ? title : title + " (" + (i + 1) + ")"), html: part };
  });
  const sourceUrl = "https://" + lang + ".wikisource.org/wiki/" + encodeURIComponent(page.replace(/ /g, "_"));
  try {
    return buildWikisourceEpub({ title, author, lang, chapters, sourceUrl });
  } catch { return null; }
}

export async function onRequest(context) {
  const { request, env, params } = context;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return dlPage("", "<p>هذه الصفحة تعمل برابط GET فقط.</p>", 405);
  }
  const token = String((params && params.token) || "").trim();
  if (!DL_PROXY_TOKEN_RE.test(token)) return expiredPage();
  const pick = await resolveDlProxy(env, token);
  if (!pick) return expiredPage();
  // Hidden gate: a Telegram pick whose book is owner-hidden
  // (per-book hidden: key, or its whole source in flags:all
  // hiddenSources — isHiddenBook, shared from dl-token.js) reads
  // exactly like an expired token, landing page included: no title,
  // no OG, no delivery page. (The mint gate inside kindle/get
  // already refused the file; this closes the title leak on a link
  // minted before the hide.) External picks carry no handle and
  // are unaffected.
  if (pick.kind === "tg" && (await isHiddenBook(env, pick.handle, pick.postId))) {
    return expiredPage();
  }

  const url = new URL(request.url);
  const go = url.searchParams.get("go") === "1";
  const fmtLabel = (pick.format || "").toUpperCase();
  if (!go) {
    const titleLine = pick.title
      ? "<p>الكتاب: «" + esc(pick.title) + "»" + (fmtLabel ? " (" + esc(fmtLabel) + ")" : "") + "</p>\n"
      : "";
    return dlPage(pick.title,
      titleLine
      + "<p><a class=\"btn\" href=\"/dl/" + token + "?go=1\">📥 تنزيل الكتاب"
      + (fmtLabel ? " (" + esc(fmtLabel) + ")" : "") + "</a></p>\n"
      + "<p class=\"note\">رابط مؤقت صالح لمدة ٢٤ ساعة — إن انتهى، اطلب الكتاب مجدداً من البوت.</p>");
  }

  if (pick.kind === "tg") {
    // Render the gated delivery page internally. The synthetic
    // request carries the identity server-side only; the response
    // HTML is scrubbed back to the dlp form before it leaves.
    const inner = new URL(url.origin + "/kindle/get");
    inner.searchParams.set("lib", "tg");
    inner.searchParams.set("dlp", token);
    if (pick.format) inner.searchParams.set("f", pick.format);
    const dpi = url.searchParams.get("dpi");
    if (dpi) inner.searchParams.set("dpi", dpi);
    const headers = new Headers();
    for (const h of ["user-agent", "cookie", "cf-connecting-ip", "accept-language"]) {
      const v = request.headers.get(h);
      if (v) headers.set(h, v);
    }
    const res = await kindleGetOnRequest({
      request: new Request(inner.toString(), { method: "GET", headers }),
      env,
    });
    const html = scrubIdentity(await res.text(), pick, token);
    return new Response(html, {
      status: res.status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    });
  }

  // External book: stream through our domain — but only after
  // the content proves it is the claimed book file.
  if (!extUrlAllowed(pick.url)) return expiredPage();
  const name = safeDownloadName(pick.title, pick.format);
  const invalidPage = () => dlPage(pick.title,
    "<p>المصدر لم يعطنا ملف كتاب صالحاً (ردّ بصفحة ويب بدلاً من الملف)، "
    + "فلم نرسل لك ملفاً تالفاً. جرّب لاحقاً أو اختر نسخة أخرى من الكتاب.</p>", 502);
  // Wikisource: generate from the MediaWiki API (ws-export
  // bot-checks our egress; never bypassed, never fetched).
  const ws = (pick.format || "").toLowerCase() === "epub" ? parseWsExportUrl(pick.url) : null;
  if (ws) {
    if (request.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          "content-type": "application/epub+zip",
          "content-disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(name),
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        },
      });
    }
    const epub = await fetchWikisourceEpub(ws.lang, ws.page, pick.title);
    if (!epub || !bookHeadOk(epub, "epub")) return invalidPage();
    return new Response(epub, {
      status: 200,
      headers: {
        "content-type": "application/epub+zip",
        "content-length": String(epub.length),
        "content-disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(name),
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    });
  }
  let upstream;
  try {
    upstream = await fetch(pick.url, {
      method: request.method === "HEAD" ? "HEAD" : "GET",
      headers: { "User-Agent": "RliBook/1.0 (+https://rlibook.tech)" },
      redirect: "follow",
    });
  } catch {
    return dlPage(pick.title, "<p>تعذّر جلب الملف الآن — حاول مجدداً بعد دقيقة.</p>", 502);
  }
  if (!upstream.ok) {
    return dlPage(pick.title, "<p>تعذّر جلب الملف الآن — حاول مجدداً بعد دقيقة.</p>", 502);
  }
  const upstreamCtype = upstream.headers.get("content-type") || "";
  if (request.method === "HEAD") {
    if (/text\/html|application\/xhtml\+xml/i.test(upstreamCtype)) return invalidPage();
    const headers = {
      "content-type": upstreamCtype || "application/octet-stream",
      "content-disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(name),
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    };
    const len = upstream.headers.get("content-length");
    if (len) headers["content-length"] = len;
    return new Response(null, { status: 200, headers });
  }
  // Peek the first chunk(s) until the magic can be judged
  // (PDF header may sit within the first 1 KiB), validate, then
  // stream the peeked bytes + the rest. Client Range is not
  // forwarded: a 200 full body is a legal answer to a Range
  // request, and a mid-file range could never be validated.
  const reader = upstream.body && upstream.body.getReader ? upstream.body.getReader() : null;
  if (!reader) {
    const bytes = new Uint8Array(await upstream.arrayBuffer());
    if (!bookHeadOk(bytes, pick.format, upstreamCtype)) return invalidPage();
    return new Response(bytes, {
      status: 200,
      headers: {
        "content-type": upstreamCtype || "application/octet-stream",
        "content-length": String(bytes.length),
        "content-disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(name),
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    });
  }
  const peeked = [];
  let peekedLen = 0;
  let upstreamDone = false;
  while (peekedLen < 1024 && !upstreamDone) {
    const { done, value } = await reader.read();
    if (done) { upstreamDone = true; break; }
    if (value && value.length) { peeked.push(value); peekedLen += value.length; }
  }
  const head = new Uint8Array(peekedLen);
  { let at = 0; for (const c of peeked) { head.set(c, at); at += c.length; } }
  if (!bookHeadOk(head, pick.format, upstreamCtype)) {
    try { await reader.cancel(); } catch { /* ignore */ }
    return invalidPage();
  }
  const stream = new ReadableStream({
    start(controller) {
      for (const c of peeked) controller.enqueue(c);
      if (upstreamDone) controller.close();
    },
    async pull(controller) {
      if (upstreamDone) return;
      const { done, value } = await reader.read();
      if (done) { upstreamDone = true; controller.close(); return; }
      if (value) controller.enqueue(value);
    },
    cancel() { return reader.cancel(); },
  });
  const headers = {
    "content-type": upstreamCtype || "application/octet-stream",
    "content-disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(name),
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  };
  const len = upstream.headers.get("content-length");
  if (len) headers["content-length"] = len;
  return new Response(stream, { status: 200, headers });
}
