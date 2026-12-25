// Cloudflare Pages Function: personal OPDS feed (Block 8, RliBook).
// Route: /opds/<fp>/ and sub-routes, via functions/opds/[[fp]].js
//   (multipath catch-all under /opds/ — context.params.fp is the
//   remaining path segments as an array).
//
//   GET /opds/<fp>/            — personal navigation feed: the 6 public
//                                 libraries (same as the combined catalog
//                                 index.xml) + "My Private Books" when
//                                 the fingerprint is valid.
//   GET /opds/<fp>/private    — the user's private books (acquisition
//                                 feed, from KV priv:<tg_id>).
//   GET /opds/<fp>/search?q=  — fingerprinted search: the public combined
//                                 search plus the user's matching private
//                                 books, prepended.
//   GET /opds/<fp>/opensearch — OpenSearch description for the search
//                                 above (same shape as opds-search.xml).
//   GET /opds/<fp>/telegram?page=N — the Telegram acquisition feed
//                                 (2026-12-01): EVERY Telegram book
//                                 (D1 books kind = channel OR group,
//                                 never drive), newest first by D1 id
//                                 DESC, 50 per page (?page=, default 1).
//                                 NO channel names anywhere — not in
//                                 the title, not in the content, not
//                                 in any link: the D1 `source` column
//                                 is never rendered, and the raw t.me
//                                 post URL (which embeds the channel
//                                 handle) is NEVER emitted. The direct
//                                 acquisition link is the handle-free
//                                 KOReader route /api/opds-dl
//                                 (KOReader fix A, 2026-12-01):
//                                 /api/opds-dl?id=<D1 id>&f=<fmt>
//                                 &t=<per-book token> — the token
//                                 (makeOpdsDlToken, dl-token.js)
//                                 carries ONLY the numeric D1 id +
//                                 format + purpose, never the handle
//                                 (not even inside its base64url
//                                 payload), and the route resolves
//                                 the id to handle/post server-side
//                                 and STREAMS the book bytes itself
//                                 (no 302 — KOReader's 302-following
//                                 in OPDS acquisition is UNTESTED, see
//                                 functions/k/[code].js). The link is
//                                 minted at feed-render time and only
//                                 for a VERIFIED fingerprint: an
//                                 unverified viewer gets the feed
//                                 without acquisition links (as
//                                 before), and a missing signing key
//                                 means no link either. Flagged books
//                                 (KV flag:<handle>:<post>) and hidden
//                                 books (KV hidden:<handle>:<post>)
//                                 are excluded per page (a flag means
//                                 NOT available). Pagination is
//                                 LIMIT/OFFSET with a next link only
//                                 when the raw page was full — no
//                                 COUNT(*) anywhere (forbidden) and no
//                                 totalResults (unknowable without a
//                                 count). D1 failure -> 500, never
//                                 partial results; no TG_D1 binding
//                                 -> 503. The feed is public data, so
//                                 it serves for an unverified
//                                 fingerprint too, exactly like the
//                                 public libraries in the root feed.
//
// Fingerprint: the 22-char base64url HMAC token the v4 bot generates
// (catalog.ts: base64url(HMAC-SHA256(CATALOG_SECRET, "rlibook:<tg_id>"))[:22]).
// Verification is a KV lookup: fp:<token> -> { tg_id, created_at }.
// A fingerprint is valid ONLY while its KV key exists; deleting the key
// revokes it. The KV binding is env.RLIBOOK_KV — bind the SAME namespace
// the bot uses (Pages project Settings -> Functions -> KV namespace
// bindings, variable RLIBOOK_KV). If the binding is missing, every
// fingerprint is treated as unverified (public catalog only) — the
// function still works, it just cannot show private books.
//
// Invalid / unknown / revoked fingerprint: the feed is still served
// (the public catalog is public) but WITHOUT the private section, and
// with a clear bilingual notice that the catalog link is not valid.
// Private books NEVER appear without a valid fingerprint.
//
// Private books are metadata only (title, author, source, added_at
// from KV priv:<tg_id>) PLUS the submitter's own private Drive
// libraries (WAVE 7, C-bot — D1: the submitter's rows in
// drive_libraries with visibility private/pending_public, joined to
// their books by source = 'drive:<folderId>'). The file itself lives
// on the user's own Drive, never on our server. An acquisition link
// is emitted when the record carries a real downloadable reference:
// drive_id (Drive uc URL, as before), tg_handle/tg_post/format (a
// short-lived signed proxy URL minted at feed-render time via
// functions/api/private-books.js — the Block 2 token issuer,
// functions/api/dl-token.js), or lib/id for Hindawi/DOAB (public
// acquisition URL). A book with no download identity (an old
// personal upload, a converted copy) still shows as metadata only,
// with the honest note below. See functions/api/private-books.js
// for the minting rules (flag/hide gates fail closed, no mint caps
// in the fingerprinted feed, proxy unconfigured -> no link).
//
// Entry format matches the existing catalog (functions/opds/search.js +
// index.xml): same <entry> shape, same acquisition link relation, same
// content-type headers, same XML escaping. One deliberate fix: the
// public combined search.js double-escapes its Drive links
// (builds the href with "&amp;" then passes it through esc() ->
// "&amp;amp;" in the output — verified live 2026-11-10). This function
// builds raw URLs and escapes exactly once, so its links are correct.

// Email-sync download links (2026-12-01): the shared minting helper
// (flag/hide gates, short-lived proxy tokens, Drive + OPDS links).
import { privateBookHasDownloadIdentity, privateDownloadUrl, privateDownloadUrls, parseSizeBytes, shouldAskCompression, converterConfigured, compressionLinkTitle, COMPRESS_DPI_CHOICES } from "../api/private-books.js";
import { makeOpdsDlToken } from "../api/dl-token.js";
//
// Free-tier friendly: root / private / opensearch do no heavy fetching
// (one KV read each); search fetches the same five search-index.json
// files the public search already fetches (~3 MB total) — same cost
// profile as the existing /opds/search. The Drive lookup (WAVE 7,
// C-bot) adds, per verified request, one tiny registry SELECT plus
// one index-served SELECT per own private library
// (WHERE source = 'drive:<folderId>' — idx_books_source serves it,
// same shape as functions/api/drive-libraries.js counts), each
// LIMIT-capped; it never runs for an unverified fingerprint, and a
// missing TG_D1 binding or a D1 error degrades to KV books only
// (fail closed — a Drive book never appears without a verified fp,
// and a lookup failure never leaks another user's books).

const NAV_CT = "application/atom+xml;profile=opds-catalog;kind=navigation; charset=utf-8";
const ACQ_CT = "application/atom+xml;profile=opds-catalog;kind=acquisition; charset=utf-8";
const OSD_CT = "application/opensearchdescription+xml; charset=utf-8";

// Same fingerprint shape as the bot (src/catalog.ts isFingerprint).
const FP_RE = /^[A-Za-z0-9_-]{22}$/;

// The eight libraries, Arabic-first — same titles, ids, hrefs, counts and
// updated dates as the combined catalog (index.xml). Counts are from the
// 2026-11-03/05 snapshot; refresh them when the catalog snapshot is rebuilt.
// The Drive entry is the FALLBACK: when D1 is reachable the root lists
// each public Drive library by name instead (getPublicDriveLibraries,
// item 4 T1/D7) — the bucket only shows when D1 is down or unbound.
// Its href is the public-libraries navigation feed built by
// telegram/tbi/drive_opds.py (public libraries only). Its content
// is the NUMBER OF PUBLIC LIBRARIES in that feed ("1 library"),
// never a book count — it once said "397 book" (Oriental Music's
// book count), which read as 397 libraries in KOReader. Refresh it
// with the snapshot whenever the public-library set changes; the
// static root index.xml node is kept in sync by drive_opds.py.
const LIBRARIES = [
  { title: "خازندار المكتبة العربية", id: "urn:static:libraries:khazendar", href: "/khazendar/index.xml", content: "6392 book", updated: "2026-11-04T00:00:00Z" },
  { title: "مكتبة صحوه", id: "urn:static:libraries:sahwa", href: "/sahwa/index.xml", content: "1593 book", updated: "2026-11-04T00:00:00Z" },
  { title: "المكتبة الإلكترونية", id: "urn:static:libraries:electronic", href: "/electronic/index.xml", content: "10552 book", updated: "2026-11-04T00:00:00Z" },
  { title: "مكتبة صفحات - هنداوي", id: "urn:static:libraries:hindawi", href: "/hindawi/index.xml", content: "1745 book", updated: "2026-11-05T00:00:00Z" },
  { title: "DOAB", id: "urn:static:libraries:doab", href: "/doab/index.xml", content: "841 book", updated: "2026-11-05T00:00:00Z" },
  { title: "Wikisource (English)", id: "urn:static:libraries:wikisource", href: "https://ws-export.wmcloud.org/opds/en/Ready_for_export.xml", content: "OPDS catalog", updated: "2026-11-05T00:00:00Z" },
  // SOURCE 3 (2026-12-08): Project Gutenberg as an external OPDS root
  // (browse-all + search; same shape as the Wikisource root above).
  // Its books are also searchable via /opds/search (SOURCE 3).
  { title: "Project Gutenberg", id: "urn:static:libraries:gutenberg", href: "https://www.gutenberg.org/ebooks/search.opds/", content: "OPDS catalog", updated: "2026-12-08T00:00:00Z" },
  { title: "مكتبات Drive", id: "urn:static:libraries:drive", href: "/drive/index.xml", content: "1 library", updated: "2026-11-26T00:00:00Z" },
];

// The six searchable libraries — same list, order and kinds as
// functions/opds/search.js (Wikisource is browse-only, no index).
// The Drive entry searches /drive/search-index.json (public only).
const SEARCH_LIBS = [
  { slug: "khazendar", label: "خازندار المكتبة العربية", kind: "drive" },
  { slug: "sahwa", label: "مكتبة صحوه", kind: "drive" },
  { slug: "electronic", label: "المكتبة الإلكترونية", kind: "drive" },
  { slug: "hindawi", label: "مكتبة صفحات - هنداوي", kind: "hindawi" },
  { slug: "doab", label: "DOAB", kind: "doab" },
  { slug: "drive", label: "مكتبات Drive", kind: "drive" },
];

const MAX_PUBLIC_RESULTS = 100; // same cap as the public search
const MAX_PRIVATE_RESULTS = 50; // private matches prepended to search
const MAX_PRIVATE_FEED = 100; // cap for the /private feed
const TELEGRAM_PAGE_SIZE = 50; // /telegram page size (see header note)
const TELEGRAM_MAX_PAGE = 10000; // bound on ?page= (OFFSET abuse guard)
const PUBLIC_UPDATED = "2026-11-05T00:00:00Z"; // same as the public search

// Parse a D1 Telegram book URL into { handle, postId } — the same
// shape tg-search.js parsePostUrl accepts (public handle or private
// slug, which may contain hyphens). Used ONLY to build the
// flag/hidden KV keys; the handle never reaches the output.
const TG_POST_RE = /^https:\/\/t\.me\/([A-Za-z0-9_-]{3,64})\/(\d{1,10})$/;
function parseTelegramPostUrl(url) {
  const m = TG_POST_RE.exec(url || "");
  if (!m) return null;
  const postId = Number(m[2]);
  if (!Number.isSafeInteger(postId) || postId < 1) return null;
  return { handle: m[1].toLowerCase(), postId };
}

const esc = (s) =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

// FNV-1a 32-bit, 8 hex chars — stable id for a private book.
function fnv1aHex(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function validIso(s) {
  if (typeof s !== "string") return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// Restored in the 2026-12-01 site merge: the OPDS Telegram feed's
// telegramEntry() uses mimeForFormat(ext) for the entry's MIME type.
// (The sync track had removed it as dead code — its acquisitionFor no
// longer calls it — but the Telegram feed still does.)
const MIME_BY_FORMAT = {
  epub: "application/epub+zip",
  pdf: "application/pdf",
  mobi: "application/x-mobipocket-ebook",
  azw3: "application/vnd.amazon.ebook",
  txt: "text/plain",
  kfx: "application/octet-stream",
};

function mimeForFormat(fmt) {
  if (!fmt) return "application/epub+zip";
  return MIME_BY_FORMAT[String(fmt).toLowerCase()] || "application/octet-stream";
}

// Returns [{ href, type, title? }] — one link normally, or the
// original + one per DPI choice when the compression rule matches
// (PDF/EPUB, over 1 MB or unknown size, converter configured —
// see functions/api/private-books.js). Drive books link straight
// to the uc URL (as before); Telegram books get a short-lived
// signed proxy URL minted at feed-render time; Hindawi/DOAB books
// link to their public acquisition URL (see functions/api/
// private-books.js for the gates: flag/hide fail closed, proxy
// unconfigured -> null).
// NOTE: build the href with a raw "&" and escape it exactly once at emit
// time — do NOT pre-escape "&amp;" here (that is the double-escape bug
// in the public combined search.js).
async function acquisitionFor(env, fp, book) {
  return privateDownloadUrl(env, fp, book);
}

/** The acquisition LINKS for one book (compression, 2026-12-01):
 *  [original] normally, [original + 150 + 100 + 72] when the rule
 *  matches — each with a distinct title so KOReader presents them
 *  as choices. `origin` is the site origin (blob URLs are
 *  absolute). [] when no link can be minted. */
async function acquisitionLinksFor(env, fp, book, origin, tgId) {
  return privateDownloadUrls(env, fp, book, origin, tgId);
}

// Verify the fingerprint against the shared KV namespace.
// Returns the Telegram user id (number) or null.
async function verifyFingerprint(env, fp) {
  if (!FP_RE.test(fp)) return null;
  const kv = env && env.RLIBOOK_KV;
  if (!kv) {
    console.warn("[opds] RLIBOOK_KV binding missing — fingerprint treated as unverified");
    return null;
  }
  try {
    const raw = await kv.get("fp:" + fp);
    if (!raw) return null;
    const rec = JSON.parse(raw);
    if (!rec) return null;
    const tg = Number(rec.tg_id);
    return Number.isFinite(tg) ? tg : null;
  } catch (e) {
    console.warn("[opds] fingerprint lookup failed:", e && e.message);
    return null;
  }
}

// Private-book metadata from KV priv:<tg_id> (array of
// { title, author, source, added_at } — same shape the v4 bot writes).
async function getPrivateBooks(env, tgId) {
  const kv = env && env.RLIBOOK_KV;
  if (!kv) return [];
  try {
    const raw = await kv.get("priv:" + tgId);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    console.warn("[opds] private books lookup failed:", e && e.message);
    return [];
  }
}

// The file id inside a Drive book URL (same regex as
// functions/api/tg-search.js parseDriveFileUrl / driveFlagKey).
const DRIVE_FILE_RE = /^https:\/\/drive\.google\.com\/file\/d\/([A-Za-z0-9_-]+)/;
function driveFileId(url) {
  const m = DRIVE_FILE_RE.exec(url || "");
  return m ? m[1] : null;
}

// Escape a LIKE pattern fragment (%, _ and the escape char itself).
function escapeLike(s) {
  return String(s).replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

// The submitter's own private Drive books from D1 (WAVE 7, C-bot).
// Two steps, both index-served, no substr() join (cf. the
// driveVisibility join in tg-search.js — same visibility rule, but
// this shape keeps the read to the viewer's own libraries only):
//   1. the viewer's private/pending_public libraries from the
//      registry (tiny table, one SELECT);
//   2. per library, its books by source = 'drive:<folderId>'
//      (idx_books_source serves it — same shape as the counts in
//      functions/api/drive-libraries.js).
// `q` ("" = list, otherwise a search) filters title/author in SQL
// so a 397-book library costs its matches, not its full list.
// Returns the privateEntry shape ({ title, author, source, drive_id,
// format }); [] when TG_D1 is unbound, the fingerprint is unverified
// (the caller only calls this when verified), or D1 fails — fail
// closed in every case: no D1 row ever reaches another user.
async function getPrivateDriveBooks(env, tgId, q, limit) {
  const db = env && env.TG_D1;
  if (!db || !tgId || !limit) return [];
  try {
    const libs = await db
      .prepare(
        "SELECT folder_id, title FROM drive_libraries" +
          " WHERE submitter_tg_id = ? AND visibility IN ('private', 'pending_public')",
      )
      .bind(tgId)
      .all();
    const rows = (libs && libs.results) || [];
    const out = [];
    const needle = (q || "").trim();
    for (const lib of rows) {
      if (out.length >= limit) break;
      const folderId = String(lib.folder_id || "");
      if (!/^[A-Za-z0-9_-]{10,64}$/.test(folderId)) continue;
      const left = limit - out.length;
      let res;
      if (needle) {
        const pat = "%" + escapeLike(needle) + "%";
        res = await db
          .prepare(
            "SELECT b.title AS title, b.author AS author, b.ext AS ext, b.url AS url" +
              " FROM books b WHERE b.source = ? AND b.kind = 'drive'" +
              " AND (b.title LIKE ? ESCAPE '\\' OR b.author LIKE ? ESCAPE '\\')" +
              " ORDER BY b.id LIMIT ?",
          )
          .bind("drive:" + folderId, pat, pat, left)
          .all();
      } else {
        res = await db
          .prepare(
            "SELECT b.title AS title, b.author AS author, b.ext AS ext, b.url AS url" +
              " FROM books b WHERE b.source = ? AND b.kind = 'drive'" +
              " ORDER BY b.id LIMIT ?",
          )
          .bind("drive:" + folderId, left)
          .all();
      }
      for (const b of (res && res.results) || []) {
        out.push({
          title: b.title || "Untitled / بدون عنوان",
          author: b.author || null,
          source: lib.title || "Drive",
          added_at: null,
          drive_id: driveFileId(b.url),
          format: b.ext || null,
        });
      }
    }
    return out;
  } catch (e) {
    console.warn("[opds] private Drive lookup failed:", e && e.message);
    return [];
  }
}

// Merge KV private books + D1 Drive books, deduping on drive_id
// (a book recorded in both places lists once). KV first, then Drive.
function mergePrivateBooks(kvBooks, driveBooks) {
  const seen = new Set();
  const out = [];
  for (const b of [...(kvBooks || []), ...(driveBooks || [])]) {
    const key = b && b.drive_id ? "d:" + b.drive_id : "t:" + (b.title || "") + "\n" + (b.author || "");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(b);
  }
  return out;
}

async function privateEntry(book, tgId, now, env, fp, origin) {
  const title = book.title || "Untitled / بدون عنوان";
  const author = book.author || null;
  const updated = validIso(book.added_at) || now;
  const id = "urn:rlibook:private:" + tgId + ":" + fnv1aHex(title + "\n" + (author || ""));
  const links = await acquisitionLinksFor(env, fp, book, origin, tgId);
  const acq = links.length ? links[0] : null;
  const source = book.source || "—";
  // No link, two honest cases: the book never had a download
  // identity (an old personal upload, a converted copy) — the
  // Block 2 note stays; or it HAS one but no link could be minted
  // right now (flagged/hidden, proxy unconfigured) — a generic
  // "unavailable" note, never the reason (a flag is not announced
  // in the feed).
  const note = acq
    ? "Source: " + source + ". / المصدر: " + source + "."
    : privateBookHasDownloadIdentity(book)
      ? "Source: " + source + ". Download unavailable right now — try again later. / المصدر: " + source + ". التحميل غير متاح حالياً — جرّب لاحقاً."
      : "Source: " + source + ". Download links for private books come with the direct-download service (Block 2). / المصدر: " + source + ". روابط التحميل هتيجي مع خدمة التحميل المباشر.";
  // One <link> per acquisition link: a single link keeps today's
  // shape (no title attribute); several carry distinct titles so
  // KOReader presents them as choices (original + one per DPI).
  const linksXml = links.map((l) =>
    '<link rel="http://opds-spec.org/acquisition" href="' + esc(l.href)
    + '" type="' + esc(l.type) + '"'
    + (l.title ? ' title="' + esc(l.title) + '"' : "") + '/>').join("");
  return (
    "<entry><title>" + esc(title) + "</title><id>" + esc(id) + "</id><updated>" + esc(updated) + "</updated>" +
    (author ? "<author><name>" + esc(author) + "</name></author>" : "") +
    '<category term="My Private Books"/>' +
    linksXml +
    '<content type="text">' + esc(note) + "</content></entry>"
  );
}

// Public Drive libraries for the OPDS root (item 4 T1/D7, 2026-12-08):
// one entry per public + active Drive library, each linking to its
// own acquisition feed (/drive/<folder>/index.xml). Counts come from
// the books table (same shape as functions/api/drive-libraries.js).
// Returns null when TG_D1 is unbound or any query fails — the caller
// falls back to the single static "مكتبات Drive" bucket entry, so
// the root never breaks. Public only: no fingerprint is needed.
async function getPublicDriveLibraries(env, now) {
  const db = env && env.TG_D1;
  if (!db) return null;
  try {
    const libs = await db
      .prepare(
        "SELECT folder_id, title, added_at FROM drive_libraries" +
          " WHERE visibility = 'public' AND status = 'active' ORDER BY title",
      )
      .bind()
      .all();
    const rows = (libs && libs.results) || [];
    const out = [];
    for (const lib of rows) {
      const folderId = String(lib.folder_id || "");
      if (!/^[A-Za-z0-9_-]{10,64}$/.test(folderId)) continue;
      let count = 0;
      try {
        const c = await db
          .prepare("SELECT COUNT(*) AS n FROM books WHERE source = ?")
          .bind("drive:" + folderId)
          .first();
        count = c ? Number(c.n) || 0 : 0;
      } catch {
        count = 0;
      }
      out.push({
        title: String(lib.title || folderId),
        id: "urn:static:libraries:drive:" + folderId,
        href: "/drive/" + folderId + "/index.xml",
        content: count + " book" + (count === 1 ? "" : "s"),
        updated: validIso(lib.added_at) || now,
      });
    }
    return out;
  } catch {
    return null;
  }
}

function rootFeed(fp, verified, privCount, now, driveLibs) {
  let out =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog">' +
    "<title>RliBook — My Catalog</title>" +
    "<id>urn:rlibook:opds:" + esc(fp) + "</id>" +
    "<updated>" + now + "</updated>" +
    '<link rel="self" href="/opds/' + esc(fp) + '/" type="' + NAV_CT + '"/>' +
    '<link rel="search" type="application/opensearchdescription+xml" href="/opds/' + esc(fp) + '/opensearch"/>';
  if (!verified) {
    out +=
      "<entry><title>This catalog link is not valid / الرابط ده مش صحيح</title>" +
      "<id>urn:rlibook:opds:" + esc(fp) + ":invalid</id>" +
      "<updated>" + now + "</updated>" +
      "<content type=\"text\">Request a new catalog file from the bot (@RliBook_bot → /kindle). This link was revoked, or it is not a catalog link. / اطلب ملف كتالوج جديد من البوت (@RliBook_bot ← /kindle). الرابط ده اتلغى أو مش رابط كتالوج.</content></entry>";
  }
  // Item 4 T1/D7: when the live Drive list loaded (driveLibs !==
  // null), the static "مكتبات Drive" bucket is replaced by one
  // entry per public Drive library, in the same position (it is
  // the last static entry). When D1 is unavailable the bucket
  // stays, so the root never loses its Drive link.
  for (const lib of LIBRARIES) {
    if (lib.id === "urn:static:libraries:drive" && driveLibs !== null) continue;
    out +=
      "<entry><title>" + esc(lib.title) + "</title><id>" + esc(lib.id) + "</id><updated>" + lib.updated + "</updated>" +
      '<link rel="subsection" href="' + esc(lib.href) + '" type="' + NAV_CT + '"/>' +
      '<content type="text">' + esc(lib.content) + "</content></entry>";
  }
  if (driveLibs !== null) {
    for (const lib of driveLibs) {
      out +=
        "<entry><title>" + esc(lib.title) + "</title><id>" + esc(lib.id) + "</id><updated>" + esc(lib.updated) + "</updated>" +
        '<link rel="subsection" href="' + esc(lib.href) + '" type="' + NAV_CT + '"/>' +
        '<content type="text">' + esc(lib.content) + "</content></entry>";
    }
  }
  // The Telegram acquisition feed: all Telegram books, newest first.
  out +=
    "<entry><title>Telegram — Newest First / تيليجرام — الأحدث أولاً</title>" +
    "<id>urn:rlibook:opds:" + esc(fp) + ":telegram</id>" +
    "<updated>" + now + "</updated>" +
    '<link rel="subsection" href="/opds/' + esc(fp) + '/telegram" type="' + ACQ_CT + '"/>' +
    "<content type=\"text\">All Telegram books, newest first — no channel names. / كل كتب تيليجرام، الأحدث أولاً — بدون أسماء قنوات.</content></entry>";
  if (verified) {
    out +=
      "<entry><title>My Private Books / كتبي الخاصة</title>" +
      "<id>urn:rlibook:opds:" + esc(fp) + ":private</id>" +
      "<updated>" + now + "</updated>" +
      '<link rel="subsection" href="/opds/' + esc(fp) + '/private" type="' + ACQ_CT + '"/>' +
      "<content type=\"text\">" + privCount + " book" + (privCount === 1 ? "" : "s") + " — only you can see them / " + privCount + " كتاب — بتظهرلك أنت بس</content></entry>";
  }
  out += "</feed>";
  return out;
}

async function privateFeed(fp, verified, tgId, books, now, env, origin) {
  const shown = verified ? books.slice(0, MAX_PRIVATE_FEED) : [];
  const subtitle = verified
    ? shown.length === 0
      ? "No private books yet — add one with /addbook in the bot (answer that you own it), or email any catalog book to your reader. / لسه مفيش كتب خاصة — ضيف واحد من /addbook في البوت (وقول إنك مالكه)، أو ابعت أي كتاب من الكتالوج لميل قارئك."
      : "Your private books — only you can see them. / كتبك الخاصة — بتظهرلك أنت بس."
    : "This catalog link is not valid — request a new catalog file from the bot (@RliBook_bot → /kindle). / الرابط ده مش صحيح — اطلب ملف كتالوج جديد من البوت.";
  let out =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog">' +
    "<title>My Private Books / كتبي الخاصة</title>" +
    "<id>urn:rlibook:opds:" + esc(fp) + ":private</id>" +
    "<updated>" + now + "</updated>" +
    '<link rel="self" href="/opds/' + esc(fp) + '/private" type="' + ACQ_CT + '"/>' +
    "<subtitle>" + esc(subtitle) + "</subtitle>" +
    "<opds:totalResults>" + shown.length + "</opds:totalResults>";
  for (const b of shown) out += await privateEntry(b, tgId, now, env, fp, origin);
  out += "</feed>";
  return out;
}

// ---- Telegram acquisition feed (/telegram) -------------------------
// One D1 page, newest first by id DESC (insertion order — the date
// column does NOT strictly follow id, so id is the ordering key).
// No COUNT(*) (forbidden): the caller learns "there is a next page"
// only from the raw page being full. Throws on D1 failure — the
// caller turns it into a 500, never partial results.
async function getTelegramPage(db, page) {
  const offset = (page - 1) * TELEGRAM_PAGE_SIZE;
  const res = await db
    .prepare(
      "SELECT id, title, author, ext, size, date, url FROM books" +
        " WHERE kind IN ('channel', 'group')" +
        " ORDER BY id DESC LIMIT ? OFFSET ?",
    )
    .bind(TELEGRAM_PAGE_SIZE, offset)
    .all();
  return (res && res.results) || [];
}

// Exclude flagged (flag:<handle>:<post>), hidden
// (hidden:<handle>:<post>) and owner-hidden-source books (the
// flags:all blob's hiddenSources handles — one extra KV read per
// feed render, not per row), one KV read per key, in parallel.
// No ►/🚩 badge renders in this feed: flagged books are EXCLUDED
// from it entirely (final badge scheme 2026-12-01 ~20:19 does not
// apply here — there is nothing flagged left to badge).
// A KV error for a row excludes that row (fail closed, same posture
// as dl-token.js isFlaggedBook/isHiddenBook); no KV binding means no
// denylist is configured, so rows pass through (same posture as
// isFlaggedBook with no KV). Filtering happens AFTER the LIMIT, so a
// page can show fewer than TELEGRAM_PAGE_SIZE entries — flagged
// books are rare, and inventing a refill loop would cost a D1 read
// per flagged row.
async function filterFlaggedHidden(env, rows) {
  const kv = env && env.RLIBOOK_KV;
  if (!kv) return rows;
  // Owner-hidden sources (flags:all hiddenSources, written by the
  // bot): every book from a listed handle is excluded, like
  // tg-search. A missing/malformed blob means no source layer (the
  // per-book keys below still decide); a KV read failure excludes
  // every parseable row — the same fail-closed posture as a per-row
  // lookup failure below.
  let hiddenSources = new Set();
  let blobFailed = false;
  try {
    const raw = await kv.get("flags:all");
    const blob = raw ? JSON.parse(raw) : null;
    if (blob && Array.isArray(blob.hiddenSources)) {
      for (const e of blob.hiddenSources) {
        if (typeof e !== "string") continue;
        const h = e.trim().replace(/^@+/, "").toLowerCase();
        if (/^[a-z0-9_-]{1,64}$/.test(h)) hiddenSources.add(h);
      }
    }
  } catch (e) {
    if (e instanceof SyntaxError) {
      // Malformed blob JSON: no source layer, per-book keys decide.
    } else {
      blobFailed = true;
      console.warn("[opds] flags:all lookup failed, rows excluded:", e && e.message);
    }
  }
  const kept = [];
  await Promise.all(
    rows.map(async (row) => {
      const parsed = parseTelegramPostUrl(row.url);
      if (!parsed) {
        kept.push(row); // unparseable URL: no flag key exists for it
        return;
      }
      if (blobFailed || hiddenSources.has(parsed.handle)) return;
      try {
        const [f, h] = await Promise.all([
          kv.get("flag:" + parsed.handle + ":" + parsed.postId),
          kv.get("hidden:" + parsed.handle + ":" + parsed.postId),
        ]);
        if (f === null && h === null) kept.push(row);
      } catch (e) {
        console.warn("[opds] telegram flag lookup failed, row excluded:", e && e.message);
      }
    }),
  );
  // Promise.all completion order is not row order — restore id DESC.
  kept.sort((a, b) => b.id - a.id);
  return kept;
}

async function telegramEntry(row, now, env, verified) {
  const title = (row.title || "").trim() || "Untitled / بدون عنوان";
  const author = (row.author || "").trim() || null;
  const updated = validIso(row.date ? row.date + "T00:00:00Z" : null) || now;
  const ext = String(row.ext || "").toLowerCase() || "epub";
  const mime = mimeForFormat(ext);
  const meta = [ext.toUpperCase(), row.size || null, row.date || null].filter(Boolean).join(" · ");
  // Handle-free book-page link (the site's own /book?q= addressing):
  // the book page is where the usual download / email flow lives.
  // An untitled book has no title to search by, so it links to the
  // Telegram index instead.
  const alt = (row.title || "").trim()
    ? "/book?q=" + encodeURIComponent((row.title || "").trim())
    : "/telegram/";
  // KOReader fix A (2026-12-01): the direct acquisition link —
  // /api/opds-dl?id=<D1 id>&f=<fmt>&t=<per-book token> — minted
  // at feed-render time (same TTL clamp as the download tokens:
  // PROXY_TOKEN_TTL_SECONDS, default 600, 60..3600; a feed left
  // open past the TTL needs a re-open, same as the private feed's
  // render-time minting). Verified fingerprints only, and only
  // when the signing key is configured: anything else keeps the
  // old no-acquisition-link behaviour (the alternate link above).
  // A mint failure is never fatal — the entry renders without the
  // acquisition link, like an unverified feed.
  // COMPRESSION (Item 1, 2026-12-01): when the DPI rule matches
  // (PDF/EPUB, size over 1 MB or unknown, converter configured —
  // same rule as the bot), the entry carries FOUR acquisition
  // links on the SAME route: the original plus one per DPI
  // (?dpi=150|100|72 — honoured by /api/opds-dl, soft-failing to
  // the original bytes on any /compress failure), each with a
  // distinct title so KOReader presents them as choices. A single
  // link carries no title (the old shape). The DPI suffix rides
  // the same token (the token carries no dpi — the route validates
  // ?dpi= itself), so no extra minting is needed.
  const baseAcq = verified && env ? await opdsDlAcquisition(env, row, ext) : null;
  let links = [];
  if (baseAcq) {
    if (shouldAskCompression(ext, parseSizeBytes(row.size), converterConfigured(env))) {
      links = [{ href: baseAcq, type: mime, title: compressionLinkTitle("orig") }];
      for (const dpi of COMPRESS_DPI_CHOICES) {
        links.push({ href: baseAcq + "&dpi=" + dpi, type: mime, title: compressionLinkTitle(dpi) });
      }
    } else {
      links = [{ href: baseAcq, type: mime }];
    }
  }
  const linksXml = links.map((l) =>
    '<link rel="http://opds-spec.org/acquisition" href="' + esc(l.href)
    + '" type="' + esc(l.type) + '"'
    + (l.title ? ' title="' + esc(l.title) + '"' : "") + '/>').join("");
  const note = links.length
    ? meta + ". Download directly in KOReader / نزّل مباشرة من KOReader."
    : meta + ". Download from the book page / التحميل من صفحة الكتاب.";
  return (
    "<entry><title>" + esc(title) + "</title>" +
    "<id>urn:rlibook:telegram:" + esc(String(row.id)) + "</id>" +
    "<updated>" + esc(updated) + "</updated>" +
    (author ? "<author><name>" + esc(author) + "</name></author>" : "") +
    '<category term="Telegram"/>' +
    '<link rel="alternate" type="text/html" href="' + esc(alt) + '"/>' +
    linksXml +
    "<content type=\"text\">" + esc(note) + "</content></entry>"
  );
}

/** Mint the /api/opds-dl acquisition href for one Telegram row, or
 *  null when it cannot be minted (no signing key, mint failure).
 *  The href carries the D1 id + format + opaque token only — no
 *  handle, no t.me URL, nothing a reader can decode into a channel
 *  name (the token payload is id + format + purpose). Exported for
 *  tests. */
export async function opdsDlAcquisition(env, row, ext) {
  try {
    const signingKey = (env && env.PROXY_SIGNING_KEY ? String(env.PROXY_SIGNING_KEY) : "").trim();
    if (!signingKey) return null;
    const id = Number(row && row.id);
    if (!Number.isSafeInteger(id) || id < 1) return null;
    const fmt = String(ext || "").toLowerCase() || "epub";
    let ttl = Number((env && env.PROXY_TOKEN_TTL_SECONDS) || 600);
    if (!Number.isFinite(ttl)) ttl = 600;
    ttl = Math.max(60, Math.min(3600, Math.floor(ttl)));
    const token = await makeOpdsDlToken(signingKey, id, fmt, ttl);
    return `/api/opds-dl?id=${id}&f=${encodeURIComponent(fmt)}&t=${encodeURIComponent(token)}`;
  } catch (e) {
    console.warn("[opds] telegram acquisition mint failed:", e && e.message);
    return null;
  }
}

async function telegramFeed(fp, page, rows, hasNext, now, env, verified) {
  const self = "/opds/" + fp + "/telegram?page=" + page;
  let entries = "";
  for (const row of rows) entries += await telegramEntry(row, now, env, verified);
  let out =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog">' +
    "<title>Telegram — Newest First / تيليجرام — الأحدث أولاً</title>" +
    "<id>urn:rlibook:opds:" + esc(fp) + ":telegram</id>" +
    "<updated>" + now + "</updated>" +
    '<link rel="self" href="' + esc(self) + '" type="' + ACQ_CT + '"/>' +
    (page > 1
      ? '<link rel="previous" href="/opds/' + esc(fp) + "/telegram?page=" + (page - 1) + '" type="' + ACQ_CT + '"/>'
      : "") +
    (hasNext
      ? '<link rel="next" href="/opds/' + esc(fp) + "/telegram?page=" + (page + 1) + '" type="' + ACQ_CT + '"/>'
      : "") +
    "<subtitle>" + esc("Page " + page + " — newest first, no channel names. / صفحة " + page + " — الأحدث أولاً، بدون أسماء قنوات.") + "</subtitle>" +
    "<opds:itemsPerPage>" + TELEGRAM_PAGE_SIZE + "</opds:itemsPerPage>" +
    entries;
  out += "</feed>";
  return out;
}

function opensearchXml(fp) {
  // Same shape as the site's opds-search.xml, with the fingerprinted template.
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">\n' +
    "<ShortName>RliBook — My Catalog search</ShortName>\n" +
    '<Url type="application/atom+xml;profile=opds-catalog;kind=acquisition" template="/opds/' + esc(fp) + '/search?q={searchTerms}"/>\n' +
    "</OpenSearchDescription>"
  );
}

// Public combined search — same libraries, order, cap (100) and entry
// shape as functions/opds/search.js, but with correct single escaping
// (see the header note) and matching on title OR author.
async function publicSearch(url, q) {
  const needle = q.toLowerCase();
  let entries = "";
  let count = 0;
  for (const lib of SEARCH_LIBS) {
    const indexUrl = new URL("/" + lib.slug + "/search-index.json", url.origin);
    const r = await fetch(indexUrl);
    if (!r.ok) {
      throw new Error("failed to load index for " + lib.slug + " (" + r.status + ")");
    }
    const books = await r.json();
    for (const b of books) {
      if (count >= MAX_PUBLIC_RESULTS) break;
      const hay = ((b.t || "") + " " + (b.a || "")).toLowerCase();
      if (!hay.includes(needle)) continue;
      let href = "";
      if (lib.kind === "drive") href = "https://drive.google.com/uc?id=" + b.i + "&export=download";
      else if (lib.kind === "hindawi") href = "https://www.hindawi.org/books/" + b.i + ".epub";
      else href = b.i; // doab: the direct EPUB URL is stored as the id
      const mime = lib.kind === "drive" ? b.m || "application/epub+zip" : "application/epub+zip";
      const urn = lib.kind === "drive" ? "urn:drive:" + b.i : lib.kind === "hindawi" ? "urn:hindawi:" + b.i : "urn:doab:" + b.i;
      entries +=
        "<entry><title>" + esc(b.t) + "</title><id>" + esc(urn) + "</id><updated>" + PUBLIC_UPDATED + "</updated>" +
        (b.a ? "<author><name>" + esc(b.a) + "</name></author>" : "") +
        '<category term="' + esc(lib.label) + '"/>' +
        '<link rel="http://opds-spec.org/acquisition" href="' + esc(href) + '" type="' + esc(mime) + '"/></entry>';
      count++;
    }
    if (count >= MAX_PUBLIC_RESULTS) break;
  }
  return { entries, count };
}

function privateMatches(books, q) {
  const needle = q.toLowerCase();
  return books
    .filter((b) => ((b.title || "") + " " + (b.author || "")).toLowerCase().includes(needle))
    .slice(0, MAX_PRIVATE_RESULTS);
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const url = new URL(request.url);

  if (request.method !== "GET") {
    return new Response("Method not allowed", { status: 405 });
  }

  // context.params.fp is the remaining path segments (an array for the
  // [[fp]] multipath route; a string if the router hands one segment).
  let segs = params && params.fp != null ? params.fp : [];
  if (typeof segs === "string") segs = [segs];
  segs = segs.filter((s) => s !== "");

  if (segs.length === 0) return new Response("Not found", { status: 404 });

  const fp = segs[0];

  // Defensive guard: /opds/search belongs to functions/opds/search.js
  // (specific routes precede catch-alls). If it ever lands here the
  // router misbehaved — never treat "search" as a fingerprint.
  if (fp === "search") return new Response("Not found", { status: 404 });
  // Same guard for /opds/qurans (functions/opds/qurans.js): "qurans"
  // is 6 chars, so it could never be a valid 22-char fingerprint —
  // but without this guard a misroute would serve the fingerprint
  // nav feed with a "not valid" notice instead of the Qurans feed.
  if (fp === "qurans") return new Response("Not found", { status: 404 });

  const sub = segs[1] || "";
  if (segs.length > 2) return new Response("Not found", { status: 404 });

  const now = new Date().toISOString();

  // Verify the fingerprint once per request (one cheap KV read).
  const tgId = await verifyFingerprint(env, fp);
  const verified = tgId !== null;

  if (sub === "") {
    // The count is the merged private list, capped at the feed cap
    // (MAX_PRIVATE_FEED) — the same books /private shows.
    const kvBooks = verified ? await getPrivateBooks(env, tgId) : [];
    const driveBooks = verified ? await getPrivateDriveBooks(env, tgId, "", MAX_PRIVATE_FEED) : [];
    const privCount = verified ? mergePrivateBooks(kvBooks, driveBooks).slice(0, MAX_PRIVATE_FEED).length : 0;
    // Item 4 T1/D7: the live public Drive libraries, one root
    // entry each (null -> the static bucket stays).
    const driveLibs = await getPublicDriveLibraries(env, now);
    return new Response(rootFeed(fp, verified, privCount, now, driveLibs), {
      status: 200,
      headers: { "content-type": NAV_CT },
    });
  }

  if (sub === "private") {
    const kvBooks = verified ? await getPrivateBooks(env, tgId) : [];
    const driveBooks = verified ? await getPrivateDriveBooks(env, tgId, "", MAX_PRIVATE_FEED) : [];
    const books = verified ? mergePrivateBooks(kvBooks, driveBooks) : [];
    return new Response(await privateFeed(fp, verified, tgId, books, now, env, url.origin), {
      status: 200,
      headers: { "content-type": ACQ_CT },
    });
  }

  if (sub === "telegram") {
    const rawPage = (url.searchParams.get("page") || "1").trim();
    const page = /^\d{1,5}$/.test(rawPage) ? Number(rawPage) : 1;
    if (page < 1 || page > TELEGRAM_MAX_PAGE) {
      return new Response("page out of range", { status: 400 });
    }
    const db = env && env.TG_D1;
    if (!db) {
      return new Response("telegram feed unavailable: D1 not configured", { status: 503 });
    }
    try {
      const rawRows = await getTelegramPage(db, page);
      const rows = await filterFlaggedHidden(env, rawRows);
      const hasNext = rawRows.length === TELEGRAM_PAGE_SIZE;
      return new Response(await telegramFeed(fp, page, rows, hasNext, now, env, verified), {
        status: 200,
        headers: { "content-type": ACQ_CT },
      });
    } catch (e) {
      return new Response("telegram feed failed: " + (e && e.message ? e.message : e), { status: 500 });
    }
  }

  if (sub === "opensearch") {
    return new Response(opensearchXml(fp), {
      status: 200,
      headers: { "content-type": OSD_CT },
    });
  }

  if (sub === "search") {
    const q = (url.searchParams.get("q") || "").trim();
    if (!q) {
      // Same empty valid feed as the public search.
      const body =
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog">' +
        "<title>Search</title><id>urn:rlibook:opds:" + esc(fp) + ":search</id><updated>" + now + "</updated>" +
        '<link rel="self" href="/opds/' + esc(fp) + '/search" type="' + ACQ_CT + '"/></feed>';
      return new Response(body, { status: 200, headers: { "content-type": ACQ_CT } });
    }
    try {
      const pub = await publicSearch(url, q);
      let privEntries = "";
      let privCount = 0;
      if (verified) {
        const books = await getPrivateBooks(env, tgId);
        const kvMatches = privateMatches(books, q);
        const driveMatches = await getPrivateDriveBooks(env, tgId, q, MAX_PRIVATE_RESULTS);
        const matches = mergePrivateBooks(kvMatches, driveMatches).slice(0, MAX_PRIVATE_RESULTS);
        privCount = matches.length;
        for (const b of matches) privEntries += await privateEntry(b, tgId, now, env, fp, url.origin);
      }
      const total = pub.count + privCount;
      const body =
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog">' +
        "<title>Search: " + esc(q) + "</title>" +
        "<id>urn:rlibook:opds:" + esc(fp) + ":search:" + esc(q) + "</id>" +
        "<updated>" + now + "</updated>" +
        '<link rel="self" href="/opds/' + esc(fp) + '/search?q=' + esc(q) + '" type="' + ACQ_CT + '"/>' +
        "<opds:totalResults>" + total + "</opds:totalResults>" +
        privEntries +
        pub.entries +
        "</feed>";
      return new Response(body, { status: 200, headers: { "content-type": ACQ_CT } });
    } catch (e) {
      // Same failure policy as the public search: name the failed index,
      // never return partial results.
      return new Response("search failed: " + (e && e.message ? e.message : e), { status: 500 });
    }
  }

  return new Response("Not found", { status: 404 });
}
