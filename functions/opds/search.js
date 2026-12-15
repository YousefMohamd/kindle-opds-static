// Cloudflare Pages Function: OPDS search across all five searchable libraries.
// Route: /opds/search?q=...
// Loads all five search-index.json files (static assets, same Pages project),
// filters by substring in title or author (case-insensitive),
// returns ONE OPDS acquisition feed, max 100 results TOTAL across all libraries.
// Result order (fixed, by library): khazendar, sahwa, electronic, hindawi, doab.
// Each entry carries its source library in a <category term="..."> element.
// Acquisition links + mime per library:
//   khazendar/sahwa/electronic — Drive uc?id links, mime from the index (b.m).
//   hindawi — https://www.hindawi.org/books/<booknr>.epub, application/epub+zip.
//   doab — the direct EPUB URL stored as the index id (b.i), application/epub+zip.
// Wikisource (English) is NOT included: it is an external catalog with no
// search index of ours, so it cannot be searched here (it stays browse-only
// as a subsection of the combined catalog). No count is invented for it.
// Failure policy: if ANY index fetch fails, the function returns HTTP 500
// naming the failed index; it never returns partial results as if complete.
// Empty query returns an empty valid feed, same as the per-library functions.
// No Drive write, no Mac server involved.
// ---- shared search-index loader (also used by functions/book.js
// and the five per-library opds/search.js) --------------------------
// The five search-index.json files total ~3 MB / ~21k books. The old
// code JSON.parse()d every index on EVERY search and then scanned
// every record — 44–53 ms CPU for a no-hit query (measured locally,
// Node 24) against Cloudflare's 10 ms free-tier budget: the shape
// of an 1102 on /book and /opds/search. The loader below fetches
// the index as text and skips the parse entirely when the needle
// provably cannot match anything in it (indexTextMayContain). A
// no-hit Arabic query across all five libraries now costs ~2–3 ms
// instead of ~45 ms; a hit still parses, exactly as before.

/** True when the raw index JSON text MAY contain the needle, i.e.
 *  when the JSON.parse cannot be skipped. Returns false only when
/// the needle provably cannot match any title/author: the needle
/// must have no cased letter in any script (needle === its own
/// lower- AND upper-case — otherwise case could differ between the
/// raw text and the lowercased scan) and no character JSON escaping
/// could hide (", backslash, control chars) or case-folding could
/// create (combining marks). The index files store raw UTF-8 (no
/// \uXXXX escapes — verified on the live files), so a caseless,
/// escape-free needle appears literally in the text iff it appears
/// in some title/author. A false positive (needle inside an id, a
/// mime or a URL) only costs a parse; a false negative is impossible
/// under the guard. Exported for tests. */
export function indexTextMayContain(text, needle) {
  if (needle !== needle.toLowerCase() || needle !== needle.toUpperCase()) return true;
  if (/["\\\x00-\x1f\u0300-\u036f]/.test(needle)) return true;
  return text.includes(needle);
}

/** Load one library's search index. Returns { books } on success,
 *  { skip: true } when the pre-filter proves the needle cannot match
 *  anything in this library (no parse, no scan — the library simply
 *  has no hits), or { error: true } when the index cannot be fetched
 *  or parsed (the caller turns this into its own 500). `needle` is
 *  the already-lowercased query. Exported for tests. */
export async function loadSearchIndex(origin, slug, needle) {
  const idxUrl = new URL("/" + slug + "/search-index.json", origin);
  let res;
  try {
    res = await fetch(idxUrl.toString(), { headers: { "accept": "application/json" } });
  } catch (e) {
    return { error: true };
  }
  if (!res.ok) return { error: true };
  let text;
  try {
    text = await res.text();
  } catch (e) {
    return { error: true };
  }
  // Shape check BEFORE the pre-filter: the text must at least look
  // like a JSON array (first non-space char `[`, last `]`). A file
  // that fails this is malformed and must error exactly as the old
  // code errored (JSON.parse throw / non-array -> 500 naming the
  // index) — without this, a corrupt index that merely lacks the
  // needle would be silently treated as "no hits". Residual,
  // stated: invalid JSON that still starts with `[` and ends with
  // `]` (broken in the middle) can only be caught by parsing, so a
  // non-matching query against such a file reads as empty instead
  // of a 500; a matching query still parses and still 500s.
  let start = 0;
  while (start < text.length && /\s/.test(text[start])) start++;
  let end = text.length - 1;
  while (end >= start && /\s/.test(text[end])) end--;
  if (start >= text.length
    || text.charCodeAt(start) !== 0x5b /* [ */
    || text.charCodeAt(end) !== 0x5d /* ] */) {
    return { error: true };
  }
  if (!indexTextMayContain(text, needle)) return { skip: true };
  let books;
  try {
    books = JSON.parse(text);
  } catch (e) {
    return { error: true };
  }
  if (!Array.isArray(books)) return { error: true };
  return { books };
}

// ---- Live backends (fail-OPEN) ----
// Static indexes are our own files: a failure is a 500. Live
// sources are best-effort: an upstream error / timeout / malformed
// reply skips that source and the search still answers with the
// rest. A dead external API must never take the whole search down.
// Every live backend is exported for tests.
//
// SOURCE 1 — Internet Archive, Arabic PUBLIC texts only.
// The public gate has TWO layers, because a borrow-only item must
// never be offered as downloadable:
//   (1) the advancedsearch query itself excludes restricted items
//       (NOT access-restricted-item:(true));
//   (2) each hit's metadata is re-checked (access-restricted-item
//       must be absent/false) before its file is picked.
// The file picker takes EPUB, then PDF (Text or Image Container),
// then DjVuTXT — and NEVER an LCP Encrypted PDF (borrow-only
// items carry one; see pickIaFile). Items with no downloadable
// file are dropped, which is also the junk filter: a mis-filed
// tool binary has no book file.
// Contact UA: IA asks heavy users to identify themselves.
import SITE from "../../site/assets/site-config.js";

export const IA_UA = SITE.CONTACT_UA;
export const IA_SEARCH_URL = "https://archive.org/advancedsearch.php";
export const IA_METADATA_URL = "https://archive.org/metadata/";
export const IA_DOWNLOAD_URL = "https://archive.org/download/";

/** Pick the downloadable file for one IA item. Order: EPUB, then
 *  PDF (Text or Image Container), then DjVuTXT. NEVER an LCP
 *  Encrypted PDF (format "LCP Encrypted PDF") — it is not
 *  downloadable. Returns { name, format, mime } or null. */
export function pickIaFile(files) {
  if (!Array.isArray(files)) return null;
  const named = (f) => f && typeof f.name === "string" && f.name.length > 0;
  const epub = files.find((f) => named(f) && /\.epub$/i.test(f.name) && f.format === "EPUB");
  if (epub) return { name: epub.name, format: "epub", mime: "application/epub+zip" };
  const pdf = files.find((f) => named(f) && /\.pdf$/i.test(f.name)
    && (f.format === "Text PDF" || f.format === "Image Container PDF"));
  if (pdf) return { name: pdf.name, format: "pdf", mime: "application/pdf" };
  const txt = files.find((f) => named(f) && /_djvu\.txt$/i.test(f.name) && f.format === "DjVuTXT");
  if (txt) return { name: txt.name, format: "txt", mime: "text/plain" };
  return null;
}

/** A title worth offering: exists, >= 2 chars, carries at least
 *  one Arabic or Latin letter (drops numeric junk like "1"). */
/** Bot-parity rights gate (website phase 2026-12-15): an IA item is
 *  offered only when its metadata proves CC / public-domain
 *  (licenseurl) or Gutenberg-collection membership. Lending /
 *  restricted collections are rejected outright. */
export function iaRightsOk(m) {
  if (!m || typeof m !== "object") return false;
  const cols = (Array.isArray(m.collection) ? m.collection : [m.collection])
    .filter(Boolean).map((c) => String(c).toLowerCase());
  if (cols.some((c) => c === "inlibrary" || c === "printdisabled" || c.includes("lending"))) return false;
  if (Object.keys(m).some((k) => k.toLowerCase().startsWith("lending"))) return false;
  const lic = String(m.licenseurl || m.license || "").toLowerCase();
  if (lic.includes("creativecommons.org") || lic.includes("publicdomain")) return true;
  return cols.some((c) => c.includes("gutenberg"));
}

export function iaTitleOk(title) {
  const t = String(title || "").trim();
  return t.length >= 2 && /[A-Za-z\u0600-\u06FF]/.test(t);
}

/** Search Internet Archive for PUBLIC Arabic texts matching the
 *  needle. Two hops: advancedsearch (public-only query) then one
 *  metadata fetch per hit (second public check + file pick).
 *  Fail-open: any error returns []. Returns [{ t, a, i, m }] in
 *  the static-index shape (i = the direct download URL). */
export async function searchInternetArchive(needle, fetchImpl = fetch, maxResults = 10) {
  const clean = String(needle || "").replace(/["()*?:]/g, " ").replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const q = `language:(ara) AND mediatype:(texts) AND NOT access-restricted-item:(true) AND (title:("${clean}") OR creator:("${clean}"))`;
  const url = new URL(IA_SEARCH_URL);
  url.searchParams.set("q", q);
  url.searchParams.append("fl[]", "identifier");
  url.searchParams.append("fl[]", "title");
  url.searchParams.append("fl[]", "creator");
  url.searchParams.set("rows", String(maxResults));
  url.searchParams.set("output", "json");
  let res;
  try {
    res = await fetchImpl(url.toString(), {
      headers: { "user-agent": IA_UA, accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
  } catch { return []; }
  if (!res || !res.ok) return [];
  let data;
  try { data = await res.json(); } catch { return []; }
  const docs = (data && data.response && data.response.docs) || [];
  // One metadata fetch per hit, in parallel; each is independent,
  // so one failure drops one book, never the rest.
  const settled = await Promise.allSettled(docs.slice(0, maxResults).map(async (d) => {
    const id = d && typeof d.identifier === "string" ? d.identifier : "";
    if (!id || !iaTitleOk(d.title)) return null;
    let meta;
    try {
      const mres = await fetchImpl(IA_METADATA_URL + encodeURIComponent(id), {
        headers: { "user-agent": IA_UA, accept: "application/json" },
        signal: AbortSignal.timeout(8000),
      });
      if (!mres || !mres.ok) return null;
      meta = await mres.json();
    } catch { return null; }
    const m = (meta && meta.metadata) || {};
    // Second public check at the item level (the query already
    // excludes restricted items; a stale index entry is caught here).
    if (m["access-restricted-item"] === true || m["access-restricted-item"] === "true") return null;
    if (!iaRightsOk(m)) return null;
    const file = pickIaFile(meta.files);
    if (!file) return null;
    const creator = Array.isArray(d.creator) ? d.creator[0] : d.creator;
    return {
      t: String(d.title).trim(),
      a: creator ? String(creator).trim() : "",
      i: IA_DOWNLOAD_URL + encodeURIComponent(id) + "/" + encodeURIComponent(file.name),
      m: file.mime,
    };
  }));
  const out = [];
  for (const s of settled) {
    if (s.status === "fulfilled" && s.value) out.push(s.value);
  }
  return out;
}

// SOURCE 2 — Open Library (search layer over the IA files).
// OL is metadata, not a file host: the downloadable file for a
// hit is the public IA scan behind it. The public gate has TWO
// layers, because a borrow-only item must never be offered as
// downloadable:
//   (1) only docs with public_scan_b=true AND ebook_access="public"
//       AND an IA identifier are kept (borrow-only / printdisabled
//       items are dropped before any metadata fetch);
//   (2) each kept hit's IA metadata is re-checked (the same
//       access-restricted check + file pick as SOURCE 1) before
//       its file is picked.
// OL search by Arabic script is weak (verified 2026-12-08: "أدب
// عربي" returns a handful of hits); transliterated queries work
// better — the needle is passed as-is, no rewriting. Rate limit:
// 1 req/s anonymous (3/s with an identified UA + contact); one
// search call per RliBook search, no bulk indexing from the live
// API (the monthly dumps are the bulk path, not this endpoint).
export const OL_UA = SITE.CONTACT_UA;
export const OL_SEARCH_URL = "https://openlibrary.org/search.json";

/** Search Open Library for PUBLIC downloadable books matching the
 *  needle. Two hops: search.json (public-only filter) then one IA
 *  metadata fetch per hit (second public check + file pick, same
 *  as SOURCE 1). Fail-open: any error returns []. Returns
 *  [{ t, a, i, m }] in the static-index shape (i = the direct
 *  download URL). */
export async function searchOpenLibrary(needle, fetchImpl = fetch, maxResults = 10) {
  const clean = String(needle || "").trim();
  if (!clean) return [];
  const url = new URL(OL_SEARCH_URL);
  url.searchParams.set("q", clean);
  url.searchParams.set("fields", "title,author_name,ia,public_scan_b,ebook_access");
  url.searchParams.set("limit", String(maxResults));
  let res;
  try {
    res = await fetchImpl(url.toString(), {
      headers: { "user-agent": OL_UA, accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
  } catch { return []; }
  if (!res || !res.ok) return [];
  let data;
  try { data = await res.json(); } catch { return []; }
  const docs = (data && data.docs) || [];
  // One metadata fetch per kept hit, in parallel; each is
  // independent, so one failure drops one book, never the rest.
  const settled = await Promise.allSettled(docs.slice(0, maxResults).map(async (d) => {
    const iaRaw = d && d.ia;
    const ia = typeof iaRaw === "string" ? iaRaw : (Array.isArray(iaRaw) ? iaRaw[0] : "");
    if (!ia) return null;
    // First public gate: only public scans, public access.
    if (d.public_scan_b !== true) return null;
    if (d.ebook_access !== "public") return null;
    const title = d && typeof d.title === "string" ? d.title : "";
    if (!iaTitleOk(title)) return null;
    let meta;
    try {
      const mres = await fetchImpl(IA_METADATA_URL + encodeURIComponent(ia), {
        headers: { "user-agent": OL_UA, accept: "application/json" },
        signal: AbortSignal.timeout(8000),
      });
      if (!mres || !mres.ok) return null;
      meta = await mres.json();
    } catch { return null; }
    const m = (meta && meta.metadata) || {};
    // Second public check at the item level (same as SOURCE 1).
    if (m["access-restricted-item"] === true || m["access-restricted-item"] === "true") return null;
    const file = pickIaFile(meta.files);
    if (!file) return null;
    const author = Array.isArray(d.author_name) ? d.author_name[0] : d.author_name;
    return {
      t: String(title).trim(),
      a: author ? String(author).trim() : "",
      i: IA_DOWNLOAD_URL + encodeURIComponent(ia) + "/" + encodeURIComponent(file.name),
      m: file.mime,
    };
  }));
  const out = [];
  for (const s of settled) {
    if (s.status === "fulfilled" && s.value) out.push(s.value);
  }
  return out;
}

// SOURCE 3 — Project Gutenberg (OPDS search feed).
// Gutendex (the JSON mirror) was measured 2026-12-08 at ~36 s per
// request from the VM (three requests: ~60 s, 36.2 s, 36.7 s) —
// far past the 8 s live-search timeout, so it would always
// fail-open to nothing. Gutenberg's own OPDS search feed answers
// in ~1 s (verified live: "pride and prejudice" -> 11 entries,
// #1342 first), same catalog, same books, and its per-book OPDS
// pages carry the acquisition links — so the search layer uses
// the OPDS feed directly. Gutendex stays the JSON alternative if
// the OPDS feed ever sunsets (2027) — the feed root below is the
// one configurable value. Two hops, like SOURCE 2:
// search.opds/?query= (entries carry a subsection link to the
// book's own .opds page) then one fetch per book page to pick the
// EPUB acquisition link. Gutenberg books are all public domain,
// so no public gate is needed; the only filter is that a usable
// EPUB link must exist. MOBI/Kindle formats are never picked
// (Send-to-Kindle rejects MOBI by email).
export const GB_UA = SITE.CONTACT_UA;
export const GB_SEARCH_URL = "https://www.gutenberg.org/ebooks/search.opds/";
export const GB_ROOT_URL = "https://www.gutenberg.org/ebooks/search.opds/";

/** Parse Gutenberg search.opds entries: [{ title, author, bookHref }].
 *  The feed is Atom; each <entry> has <title>, <content type="text">
 *  (the author) and a subsection <link> to /ebooks/<id>.opds. The
 *  feed-level <title> ("All Books") sits outside any <entry>, so it
 *  is never picked up. */
export function parseGbSearchEntries(feedXml) {
  if (typeof feedXml !== "string") return [];
  const out = [];
  for (const m of feedXml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const e = m[1];
    const title = /<title>([^<]*)<\/title>/.exec(e);
    const author = /<content[^>]*>([^<]*)<\/content>/.exec(e);
    const sub = /<link[^>]*rel="subsection"[^>]*href="([^"]+)"[^>]*>/.exec(e)
      || /<link[^>]*href="([^"]+)"[^>]*rel="subsection"[^>]*>/.exec(e);
    if (!title || !sub) continue;
    out.push({ title: title[1].trim(), author: author ? author[1].trim() : "", bookHref: sub[1] });
  }
  return out;
}

/** Pick the EPUB acquisition href from a Gutenberg per-book OPDS
 *  page. Prefers EPUB3 with images (labelled "E-readers incl.
 *  Send-to-Kindle"), then EPUB with images, then EPUB without
 *  images — but only while the file is small enough to serve:
 *  Gutenberg's Varnish cache refuses very large objects
 *  (verified 2026-12-08: the 24.8 MB EPUB3 of #1342 returns 503
 *  "Response object too large", while the 609 KB noimages EPUB
 *  and the 184 KB EPUB3 of #11 download fine). So an EPUB over
 *  10 MB loses to the smaller noimages file, which always
 *  downloads; the exact Varnish cutoff (between ~1 MB and
 *  ~25 MB) was not mapped — 10 MB is a conservative margin.
 *  Returns null when no EPUB acquisition link exists. */
export function pickGbEpub(opdsXml) {
  if (typeof opdsXml !== "string") return null;
  const links = [];
  for (const m of opdsXml.matchAll(/<link\b[^>]*>/g)) {
    const tag = m[0];
    if (!tag.includes('type="application/epub+zip"')) continue;
    const href = /href="([^"]+)"/.exec(tag);
    if (!href) continue;
    const len = /length="(\d+)"/.exec(tag);
    links.push({ href: href[1], length: len ? Number(len[1]) : Infinity });
  }
  if (!links.length) return null;
  const MAX_SERVED = 10 * 1024 * 1024;
  const rank = (u) =>
    u.includes(".epub3.images") ? 0 : u.includes(".epub.images") ? 1 : u.includes(".epub.noimages") ? 2 : 3;
  const small = links.filter((l) => l.length <= MAX_SERVED);
  const pool = small.length ? small : links;
  pool.sort((a, b) => rank(a.href) - rank(b.href) || a.length - b.length);
  return pool[0].href;
}

/** Search Project Gutenberg for books matching the needle.
 *  Two hops: search.opds/?query=, then one .opds fetch per hit
 *  (in parallel; one failure drops one book, never the rest).
 *  Fail-open: any error returns []. Returns [{ t, a, i, m }] in
 *  the static-index shape (i = the direct download URL). */
export async function searchGutenberg(needle, fetchImpl = fetch, maxResults = 10) {
  const clean = String(needle || "").trim();
  if (!clean) return [];
  const url = new URL(GB_SEARCH_URL);
  url.searchParams.set("query", clean);
  let res;
  try {
    res = await fetchImpl(url.toString(), {
      headers: { "user-agent": GB_UA, accept: "application/atom+xml" },
      signal: AbortSignal.timeout(8000),
    });
  } catch { return []; }
  if (!res || !res.ok) return [];
  let xml;
  try { xml = await res.text(); } catch { return []; }
  const entries = parseGbSearchEntries(xml).slice(0, maxResults);
  const settled = await Promise.allSettled(entries.map(async (e) => {
    const bookUrl = e.bookHref.startsWith("http") ? e.bookHref : "https://www.gutenberg.org" + e.bookHref;
    let page;
    try {
      const pres = await fetchImpl(bookUrl, {
        headers: { "user-agent": GB_UA, accept: "application/atom+xml" },
        signal: AbortSignal.timeout(8000),
      });
      if (!pres || !pres.ok) return null;
      page = await pres.text();
    } catch { return null; }
    const href = pickGbEpub(page);
    if (!href) return null;
    return { t: e.title, a: e.author, i: href, m: "application/epub+zip" };
  }));
  const out = [];
  for (const s of settled) {
    if (s.status === "fulfilled" && s.value) out.push(s.value);
  }
  return out;
}

// SOURCE 4 — Wikisource Arabic (MediaWiki search + ws-export).
// Two different services: the search API finds the book's page
// title; the EPUB is generated on demand by ws-export from that
// title (verified live 2026-12-08: "ألف ليلة وليلة" -> HTTP 200,
// 454,483 B valid EPUB in 2.3 s). No per-hit export check: the
// title came from the search API, so the page exists, and
// triggering a full export per hit would cost seconds per book
// and waste generation work — the URL is offered as-is and the
// file is fetched when the user taps it. Only top-level pages
// (no "/" — subpages like "الجزء الأول" export one part only)
// in the main namespace are kept. Author is empty: the search
// API returns no author field (the feed omits <author> then).
export const WS_UA = SITE.CONTACT_UA;
export const WS_API_URL = "https://ar.wikisource.org/w/api.php";
export const WS_EXPORT_URL = "https://ws-export.wmcloud.org/";

/** Search Wikisource Arabic for books matching the needle.
 *  One hop (search API only). Fail-open: any error returns [].
 *  Returns [{ t, a, i, m }] (i = the ws-export EPUB URL). */
export async function searchWikisourceAr(needle, fetchImpl = fetch, maxResults = 10) {
  const clean = String(needle || "").trim();
  if (!clean) return [];
  const url = new URL(WS_API_URL);
  url.searchParams.set("action", "query");
  url.searchParams.set("format", "json");
  url.searchParams.set("list", "search");
  url.searchParams.set("srsearch", clean);
  url.searchParams.set("srnamespace", "0");
  url.searchParams.set("srlimit", String(maxResults));
  let res;
  try {
    res = await fetchImpl(url.toString(), {
      headers: { "user-agent": WS_UA, accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
  } catch { return []; }
  if (!res || !res.ok) return [];
  let data;
  try { data = await res.json(); } catch { return []; }
  const hits = (data && data.query && data.query.search) || [];
  const out = [];
  for (const h of hits) {
    const title = h && typeof h.title === "string" ? h.title.trim() : "";
    if (!title || title.includes("/")) continue;
    if (h.ns !== undefined && h.ns !== 0) continue;
    const page = encodeURIComponent(title.replace(/ /g, "_"));
    out.push({
      t: title,
      a: "",
      i: WS_EXPORT_URL + "?format=epub&lang=ar&page=" + page,
      m: "application/epub+zip",
    });
    if (out.length >= maxResults) break;
  }
  return out;
}

export async function onRequest(context) {
  const url = new URL(context.request.url);
  if (context.request.method !== "GET") {
    return new Response("Method not allowed", {status: 405});
  }
  const q = (url.searchParams.get("q") || "").trim();
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  if (!q) {
    return new Response('<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog"><title>Search combined</title><id>urn:search:combined</id><updated>2026-11-05T00:00:00Z</updated></feed>', {headers: {"content-type": "application/atom+xml;profile=opds-catalog;kind=acquisition; charset=utf-8"}});
  }
  const LIBS = [
    {slug: "khazendar", label: "خازندار المكتبة العربية", kind: "drive"},
    {slug: "sahwa", label: "مكتبة صحوه", kind: "drive"},
    {slug: "electronic", label: "المكتبة الإلكترونية", kind: "drive"},
    {slug: "hindawi", label: "مكتبة صفحات - هنداوي", kind: "hindawi"},
    {slug: "doab", label: "DOAB", kind: "doab"},
    // Drive libraries (WAVE 4, WS8): /drive/search-index.json is built
    // by telegram/tbi/drive_opds.py from the D1 batch — PUBLIC
    // libraries only (a private/pending library never enters it).
    // Same kind="drive" branch below builds the uc download link
    // from the Drive file id (b.i).
    {slug: "drive", label: "مكتبات Drive", kind: "drive"},
    // Live backends (fail-open — a dead upstream skips, never 500s).
    // SOURCE 1: Internet Archive, Arabic public texts only.
    {slug: "ia", label: "Internet Archive", kind: "ia", live: true},
    // SOURCE 2: Open Library — search layer over the IA files.
    {slug: "ol", label: "Open Library", kind: "ol", live: true},
    // SOURCE 3: Project Gutenberg (English classics, OPDS search).
    {slug: "gutenberg", label: "Project Gutenberg", kind: "gutenberg", live: true},
    // SOURCE 4: Wikisource Arabic (heritage texts, ws-export EPUB).
    {slug: "wsar", label: "Wikisource (Arabic)", kind: "wsar", live: true},
  ];
  const needle = q.toLowerCase();
  const hits = [];
  for (const lib of LIBS) {
    if (lib.live) {
      // Live backend: fail-open by design (see searchInternetArchive).
      const live = lib.slug === "ia" ? await searchInternetArchive(q, fetch, 3)
        : lib.slug === "ol" ? await searchOpenLibrary(q, fetch, 3)
        : lib.slug === "gutenberg" ? await searchGutenberg(q, fetch)
        : lib.slug === "wsar" ? await searchWikisourceAr(q, fetch) : [];
      for (const b of live) {
        hits.push({lib, b});
        if (hits.length >= 100) break;
      }
      if (hits.length >= 100) break;
      continue;
    }
    // A missing or malformed index is a 500 naming the failed index —
    // never an uncaught throw (a bare 500 from the runtime) and never
    // partial results presented as complete. A library the pre-filter
    // clears ({ skip: true }) simply has no hits — no parse, no scan.
    const loaded = await loadSearchIndex(url.origin, lib.slug, needle);
    if (loaded.error) {
      return new Response("search index not found: /" + lib.slug + "/search-index.json", {status: 500});
    }
    if (loaded.skip) continue;
    const books = loaded.books;
    for (const b of books) {
      if (((b.t || "") + " " + (b.a || "")).toLowerCase().includes(needle)) {
        hits.push({lib, b});
        if (hits.length >= 100) break;
      }
    }
    if (hits.length >= 100) break;
  }
  let out = '<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog">';
  out += "<title>Search: " + esc(q) + "</title><id>urn:search:combined:" + esc(q) + "</id><updated>2026-11-05T00:00:00Z</updated>";
  out += '<link rel="self" href="/opds/search?q=' + encodeURIComponent(q) + '" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>';
  out += "<opds:totalResults>" + hits.length + "</opds:totalResults>";
  for (const {lib, b} of hits) {
    let id, href;
    if (lib.kind === "drive") {
      id = "urn:drive:" + b.i;
      href = "https://drive.google.com/uc?id=" + b.i + "&export=download";
    } else if (lib.kind === "hindawi") {
      id = "urn:hindawi:" + b.i;
      href = "https://www.hindawi.org/books/" + b.i + ".epub";
    } else if (lib.kind === "ia") {
      // IA: the id IS the direct download URL (same shape as DOAB).
      id = "urn:ia:" + b.i;
      href = b.i;
    } else if (lib.kind === "ol") {
      // OL: the id IS the direct download URL (same shape as IA/DOAB).
      id = "urn:ol:" + b.i;
      href = b.i;
    } else if (lib.kind === "gutenberg") {
      // Gutenberg: the id IS the direct download URL (same shape as IA/OL/DOAB).
      id = "urn:gutenberg:" + b.i;
      href = b.i;
    } else if (lib.kind === "wsar") {
      // Wikisource Arabic: the id IS the ws-export EPUB URL.
      id = "urn:wsar:" + b.i;
      href = b.i;
    } else {
      id = "urn:doab:" + b.i;
      href = b.i;
    }
    out += "<entry><title>" + esc(b.t) + "</title><id>" + esc(id) + "</id><updated>2026-11-05T00:00:00Z</updated>";
    if (b.a) out += "<author><name>" + esc(b.a) + "</name></author>";
    out += '<category term="' + esc(lib.label) + '"/>';
    out += '<link rel="http://opds-spec.org/acquisition" href="' + esc(href) + '" type="' + esc(b.m || "application/epub+zip") + '"/>';
    out += "</entry>";
  }
  out += "</feed>";
  return new Response(out, {headers: {"content-type": "application/atom+xml;profile=opds-catalog;kind=acquisition; charset=utf-8"}});
}
