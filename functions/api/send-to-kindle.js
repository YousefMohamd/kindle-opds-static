// Cloudflare Pages Function: "Send to my Kindle" (RliBook, Problem 1).
// Route: GET /api/send-to-kindle?lib=<slug>&id=<book id>&f=<fmt>&t=<title>
//        [&fp=<fingerprint> | &to=<name@kindle.com>]
//
//   GET /api/send-to-kindle?lib=hindawi&id=13028368&f=epub&t=...&fp=<fp>
//     -> 200 text/html — confirmation page (Kindle-browser friendly):
//        "sent to mo***@kindle.com — check your library in a few minutes".
//
// WHY THIS EXISTS (the Kindle download format blocker, 2026-11-12):
// The Kindle's built-in browser refuses to download EPUB/PDF at all:
//   "Invalid File Type — Only files with the extension .AZW, .PRC, .MOBI
//    or .TXT can be downloaded to your Kindle."
// And the dialog's ".AZW" does NOT cover ".azw3": an independent report
// (BicBucStriim #287) shows a *.azw3 download hitting the same error
// while the same book as *.mobi downloads fine. So there is NO direct
// browser download for the catalog's EPUB/PDF books — not even via AZW3.
// (The Block 2 proxy does not fix this either: it streams the ORIGINAL
// format, so an EPUB book still arrives as an EPUB the browser blocks.)
//
// The working path is Amazon's own Send-to-Kindle email: EPUB is
// ACCEPTED by email (Amazon converts it to AZW3/KFX on delivery) while
// MOBI/AZW by email was discontinued in late 2023. So this Function
// fetches the original EPUB/PDF, attaches it to an email from
// send@rlibook.tech, and sends it to the user's @kindle.com address
// via the Resend API — the same sender + API key the bot already uses
// successfully for the catalog file (v4.7.3, tested end-to-end
// 2026-11-12). No new host, no card, no payment, no conversion.
//
// Identity (who the Kindle email belongs to) — three ways, first wins:
//   1. fp=<fingerprint>: the fingerprint from the user's personal
//      catalog file. KV fp:<token> -> {"tg_id": N}, then
//      kindle_email:<tg_id> -> the @kindle.com address the user gave
//      the bot. No typing, no spoofing another user's address.
//   1b. rlb_fp cookie (auto-recognition, 2026-11-20): the same
//      fingerprint, set as a cookie by /api/identify when the reader
//      first opened the site from the catalog (or linked with a /link
//      code). Used when ?fp= is absent — so a recognised reader does
//      not have to re-open the book from the catalog.
//   2. to=<name@kindle.com>: typed into the form on the /book page.
//      Only used when no fingerprint is present (the dictionary files
//      already sent to users link to /book WITHOUT a fingerprint).
//      Validated to end in @kindle.com; rate-limited per destination
//      and per IP (below). Amazon drops mail from unapproved senders
//      anyway, so this can only reach people who already approved
//      send@rlibook.tech — i.e. RliBook users.
//   Neither present -> an HTML page with the email form (GET, no JS),
//   so a bare link to this endpoint still works on the Kindle browser.
//
// Drive visibility (WAVE 7): a private/pending Drive library's file
// is emailed ONLY to its submitter (pending: + the owner) — the gate
// in onRequest, via driveBookLibrary (D1 registry lookup). Honest
// limit: "private" is unlisted, NOT access-controlled. The uc fetch
// itself needs only the file id, and the file must be "Anyone with
// the link" public for the fetch to work at all — so anyone who
// already holds a file id can still fetch the raw uc URL directly
// (browser/USB). The gate closes the SERVER-mediated paths (this
// email endpoint + the /read reader), not the direct link.
//
// Env (Pages dashboard -> Settings -> Functions; secrets, never in repo):
//   RESEND_API_KEY  (required unless BREVO_API_KEY is set) — the SAME
//                     Resend key the bot uses. Secrets are per-project:
//                     the bot's key does NOT carry over to Pages; add
//                     it to the Pages project.
//   BREVO_API_KEY   (optional) — the Brevo fallback key (round 3):
//                     when Resend fails (429 daily cap or any other
//                     failure) the same email is retried via Brevo
//                     (300/day free). At least one of the three keys
//                     must be set. rlibook.tech must be verified in
//                     Brevo first (Brevo code + DKIM TXT records in
//                     the Cloudflare DNS); Brevo's free plan adds a
//                     "Sent with Brevo" footer to fallback emails, and
//                     .epub is NOT on Brevo's supported-attachment
//                     list (unverified — test a live EPUB send first).
//                     See functions/api/email-send.js.
//   SMTP2GO_API_KEY (optional) — the SMTP2GO fallback key (round 4):
//                     when Brevo also fails the same email is
//                     retried via SMTP2GO (200/day free, 1,000/month).
//                     The sending domain must be verified in SMTP2GO
//                     first (until then: 25/hour cap, lifted on
//                     request after verification). No evidence of a
//                     forced footer on free (unconfirmed — verify
//                     with a live test send); .epub is not blocked
//                     by any published rule (live send untested).
//                     See functions/api/email-send.js.
//   RLIBOOK_KV      (required) — KV binding, the SAME namespace the bot
//                     uses (id b5c90a91d24c424db87bf09e3883654f).
//                     Needed for fp lookup AND for rate-limit counters.
//                     Without it the endpoint refuses (503).
//   TG_D1           (optional) — D1 binding (the Telegram catalog
//                     database, same as /api/drive-libraries). Used
//                     ONLY by the Drive visibility gate (WAVE 7):
//                     file id -> books.url -> source drive:<folder>
//                     -> drive_libraries visibility + submitter.
//                     Unbound, or a D1 error, passes the gate open
//                     — see driveLibraryAllows. No D1 writes; 1-2
//                     indexed reads per Drive send.
//   PROXY_BASE_URL  (Telegram books only, optional for now) — e.g.
//                     https://rlibook-download-proxy.onrender.com (no trailing
//                     slash). Unset -> Telegram sends fail cleanly with
//                     an honest 503 page; OPDS sends are unaffected.
//   PROXY_SIGNING_KEY (Telegram books only) — the SAME value as the
//                     proxy's secret (generate once, reuse both sides).
//                     Unset -> same honest 503 as above.
//
// Limits (abuse bounds; Resend free tier is 100 emails/day, Brevo
// fallback 300/day, SMTP2GO fallback 200/day — 600/day combined,
// project-wide):
//   MAX_FILE_BYTES  25 MB raw (~33 MB base64, under Resend's 40 MB
//                   per-email cap after encoding, and inside a Worker's
//                   128 MB memory). Send-to-Kindle itself caps at 50 MB.
//   DAILY_PER_DEST  5 sends/day per destination address.
//   DAILY_PER_IP    20 sends/day per client IP.
//   A send that FAILS after the counters were taken gives the counts
//   back (refund in failPage), so a failed book fetch never burns the
//   daily quota. KV has no atomic increment: two requests in the same
//   millisecond can both pass the check — the caps bound the damage.
//   Only EPUB / PDF / DOC / DOCX / TXT are sent (Send-to-Kindle's list).
//   MOBI/AZW are REFUSED here — Amazon rejects them by email now —
//   with a page that says so and points at the direct-download link.
//
// Free-tier friendly: 2-4 KV ops + 2 fetches (book + Resend) per send.

// Telegram books (lib=tg, W6): fetched from the Block 2 download proxy
// (see proxyDownloadUrl below) — the proxy streams the file from the
// Telegram post, and this endpoint emails it like any OPDS book.
// The proxy base URL is NOT set yet (PROXY_BASE_URL unset — the proxy
// is not deployed); until it is, Telegram sends fail cleanly with an
// honest "not configured" page (503), never silently.
import { makeToken, driveFileUrl, driveBookLibrary, driveLibraryAllows, dlProxyParams, isHiddenBook } from "./dl-token.js";
// Re-exported (WAVE 7 follow-up A4): the Drive visibility helpers
// now live in dl-token.js (single definition shared by the mint
// side and this serve side); this file imports them, it no longer
// defines them. The re-export keeps existing importers
// (send-to-kindle.test.mjs) working unchanged.
export { driveFileUrl, driveBookLibrary, driveLibraryAllows } from "./dl-token.js";
import { sendEmailWithFallback } from "./email-send.js";
import { parseCookies, COOKIE_NAME } from "./identify.js";
import { buildPrivateBookRecord, recordPrivateBook } from "./private-books.js";
import SITE from "../../site/assets/site-config.js";

export const RESEND_API_URL = "https://api.resend.com/emails";
export const KINDLE_SENDER = SITE.SEND_EMAIL;
export const RESEND_FROM = SITE.SEND_FROM;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const DAILY_PER_DEST = 5;
export const DAILY_PER_IP = 20;
/** Idempotency window for one (destination + book): a repeat of the
 *  exact same send inside this window returns the confirmation page
 *  WITHOUT sending a second email (W4, 2026-11-12 — the triple-send
 *  fix). 600 s is long enough to swallow a double-tap / refresh /
 *  back-button re-send, short enough that a deliberate re-send after
 *  a few minutes still works. */
export const DEDUPE_TTL_SECONDS = 600;
export const SENDABLE_FORMATS = new Set(["epub", "pdf", "doc", "docx", "txt"]);

const LIBS = {
  khazendar: { kind: "drive", label: "خازندار" },
  sahwa: { kind: "drive", label: "مكتبة صحوه" },
  electronic: { kind: "drive", label: "المكتبة الإلكترونية" },
  hindawi: { kind: "hindawi", label: "هنداوي" },
  doab: { kind: "doab", label: "DOAB" },
  // Drive-library books (WAVE 4, WS8): lib=drive&id=<Drive file id>,
  // linked from /book for kind='drive' results. The kind="drive"
  // branch of resolveAcquisitionUrl builds the uc download URL, so
  // no new fetch path is needed — the file comes straight from
  // Drive, with the same magic-bytes + HTML-rejection guards.
  drive: { kind: "drive", label: "مكتبة Drive" },
  // Live OPDS sources (2026-12-08): the id IS the direct file URL
  // (same shape as DOAB) — the fallback branch of
  // resolveAcquisitionUrl already returns it as-is, so these
  // entries unlock email/download for them with no new fetch path.
  // The public-only gate lives in the search backend
  // (functions/opds/search.js), not here.
  ia: { kind: "ia", label: "Internet Archive" },
  ol: { kind: "ol", label: "Open Library" },
  gutenberg: { kind: "gutenberg", label: "Project Gutenberg" },
  wsar: { kind: "wsar", label: "Wikisource (Arabic)" },
};

const FORMAT_MIME = {
  epub: "application/epub+zip",
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  txt: "text/plain",
};

// --- Flexible compression (Track 2, 2026-12-01) --------------------
// COMPRESSION-ASK RULE (same rule as the bot's shouldAskCompression
// in src/convert.ts — the two MUST stay identical): the DPI question
// is asked ONLY when compression would reduce quality — format PDF
// or EPUB (the only formats a DPI downscale shrinks), the file over
// 1 MB, and the converter configured (CONVERTER_URL +
// CONVERTER_SECRET as Pages env vars; unset -> no question, the
// original file is sent, exactly like the bot). TXT/DOC/DOCX are
// never asked. The question is asked AFTER the bytes are fetched
// (only then is the size known) and BEFORE any email is sent — the
// choice page releases the dedupe claim + rate-limit counts, so
// tapping a size is a fresh send, never a blocked repeat. A failed
// /compress call (converter down, 404, timeout, error) always falls
// back to the ORIGINAL bytes — compression never breaks delivery.
// `dpi` rides on the URL (?dpi=150|100|72|orig) so the plain-HTML
// choice page needs no JavaScript (Kindle-safe) and the choice
// survives a refresh; the drain job for queued sends re-applies the
// same dpi when it re-fetches (queuePayload carries it).
export const COMPRESSION_MIN_BYTES = 1024 * 1024; // 1 MB
export const COMPRESSIBLE_FORMATS = new Set(["pdf", "epub"]);
export const COMPRESS_DPI_CHOICES = new Set(["150", "100", "72", "orig"]);

/** Parse ?dpi= into 150 | 100 | 72 | "orig", or null when absent /
// invalid (a tampered value never smuggles another DPI). */
export function parseDpiParam(raw) {
  const v = String(raw || "").trim().toLowerCase();
  if (v === "orig") return "orig";
  if (v === "150" || v === "100" || v === "72") return Number(v);
  return null;
}

/** True when the converter is configured in env (same shape as the
 *  bot's converterConfig). Exported for tests. */
export function converterConfigured(env) {
  return !!(
    env && (env.CONVERTER_URL || "").trim() &&
    (env.CONVERTER_SECRET || "").trim()
  );
}

/** Compress bytes via the converter-lite /compress endpoint. Returns
 *  the compressed bytes, or null on ANY failure (unconfigured,
 *  non-200, X-Compress-Error, empty response, thrown fetch) — the
 *  caller then sends the ORIGINAL bytes. Never throws. Exported
 *  for tests. */
export async function compressBookBytes(env, bytes, mime, dpi, fetchImpl = fetch) {
  const url = (env.CONVERTER_URL || "").trim().replace(/\/+$/, "");
  const secret = env.CONVERTER_SECRET || "";
  if (!url || !secret) return null;
  try {
    const res = await fetchImpl(url + "/compress?max_dpi=" + dpi, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + secret,
        "Content-Type": mime,
      },
      body: bytes,
    });
    if (!res.ok) return null;
    if (res.headers && res.headers.get && res.headers.get("X-Compress-Error")) return null;
    const out = new Uint8Array(await res.arrayBuffer());
    if (out.length === 0) return null;
    // Content gate (2026-12-23 audit): a converter error page
    // must never replace the book — invalid output falls back
    // to the original bytes like any other compress failure
    // (the bot's compressBookBytes already did this; the site
    // copy did not).
    const fmt = String(mime || "").includes("pdf") ? "pdf"
      : String(mime || "").includes("epub") ? "epub" : "";
    if (fmt && !magicBytesOk(out, fmt)) return null;
    return out;
  } catch {
    return null;
  }
}

/** A Kindle email address ends with @kindle.com (case-insensitive). */
export function isKindleEmail(addr) {
  const a = (addr || "").trim().toLowerCase();
  return /^[^\s@]+@kindle\.com$/.test(a);
}

/** Where the book file comes from — the same acquisition URLs as
 *  functions/book.js: Drive download, Hindawi EPUB, or the DOAB URL. */
export function resolveAcquisitionUrl(lib, id) {
  const l = LIBS[lib];
  if (!l) return null;
  if (!id) return null;
  if (l.kind === "drive") {
    if (!/^[A-Za-z0-9_-]{10,80}$/.test(id)) return null;
    return "https://drive.google.com/uc?id=" + id + "&export=download";
  }
  if (l.kind === "hindawi") {
    if (!/^\d{1,12}$/.test(id)) return null;
    return "https://www.hindawi.org/books/" + id + ".epub";
  }
  // doab: the id IS the full file URL (from the search index).
  // Bounded: a URL longer than 2048 chars is not a real file link.
  if (id.length > 2048 || !/^https:\/\/[^\s]+$/.test(id)) return null;
  return id;
}

/** True when the bytes start like an HTML document (bot-check /
 *  login / Drive warning page). Mirrors the bot's looksLikeHtml. */
export function looksLikeHtmlHead(bytes) {
  if (!bytes || bytes.length === 0) return false;
  let i = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
  while (i < bytes.length && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) i++;
  const head = new TextDecoder("utf-8")
    .decode(bytes.subarray(i, Math.min(bytes.length, i + 512))).toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html")
    || head.startsWith("<head") || head.includes("<!doctype html")
    || /<html[\s>]/.test(head);
}

function hasZipEnd(bytes) {
  const from = Math.max(0, bytes.length - (65536 + 22));
  for (let i = bytes.length - 4; i >= from; i--) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) return true;
  }
  return false;
}

function hasPdfEnd(bytes) {
  const from = Math.max(0, bytes.length - 8192);
  for (let i = bytes.length - 5; i >= from; i--) {
    if (bytes[i] === 0x25 && bytes[i + 1] === 0x25 && bytes[i + 2] === 0x45
      && bytes[i + 3] === 0x4f && bytes[i + 4] === 0x46) return true;
  }
  return false;
}

/** Content must match the claimed format — a Drive warning page or
 *  a landing page is HTML, not a book, and must never be emailed.
 *  Full-bytes check (2026-12-23 audit): HTML always rejects;
 *  EPUB/DOCX need PK head AND zip end (truncation); PDF needs
 *  %PDF (first 1 KiB) AND %%EOF (last 8 KiB); DOC needs OLE;
 *  TXT rejects HTML/XML-error heads and JSON/XML/HTML
 *  content-types. Mirrors the bot's validateBookBytes. */
export function magicBytesOk(bytes, fmt, contentType) {
  if (!bytes || bytes.length < 4) return false;
  if (looksLikeHtmlHead(bytes)) return false;
  const f = String(fmt || "").toLowerCase();
  if (f === "pdf") {
    let head = false;
    const limit = Math.min(bytes.length - 4, 1024);
    for (let j = 0; j <= limit; j++) {
      if (bytes[j] === 0x25 && bytes[j + 1] === 0x50 && bytes[j + 2] === 0x44 && bytes[j + 3] === 0x46) { head = true; break; }
    }
    return head && hasPdfEnd(bytes);
  }
  if (f === "epub" || f === "docx" || f === "cbz" || f === "zip" || f === "odt") {
    return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04
      && hasZipEnd(bytes);
  }
  if (f === "doc") {
    return bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0; // OLE
  }
  if (f === "mobi" || f === "azw" || f === "azw3" || f === "prc") {
    if (bytes.length < 68) return false;
    const tag = "BOOKMOBI";
    for (let j = 0; j < tag.length; j++) if (bytes[60 + j] !== tag.charCodeAt(j)) return false;
    return true;
  }
  if (f === "txt") {
    if (/text\/html|application\/xhtml\+xml|application\/json|application\/xml|text\/xml/i.test(contentType || "")) return false;
    const head = new TextDecoder("utf-8").decode(bytes.subarray(0, Math.min(bytes.length, 256))).toLowerCase();
    if (head.includes("<error>") || head.includes("<error ")) return false;
    return true;
  }
  // kfx / unknown binary container: HTML already rejected
  // above; a JSON/XML error answer still rejects.
  if (/text\/html|application\/xhtml\+xml|application\/json|application\/xml|text\/xml/i.test(contentType || "")) return false;
  const head = new TextDecoder("utf-8").decode(bytes.subarray(0, Math.min(bytes.length, 64))).trimStart().toLowerCase();
  if (head.startsWith("{") || head.startsWith("<?xml") || head.startsWith("<error")) return false;
  return true;
}

/** Head-only variant for streaming paths (peek, then stream):
 *  same rules minus the tail checks a stream cannot know yet.
 *  A truncated tail can still slip a stream — the head gate
 *  stops the HTML/error-page class, which is the bug class. */
export function bookHeadOk(bytes, fmt, contentType) {
  if (!bytes || bytes.length === 0) return false;
  if (looksLikeHtmlHead(bytes)) return false;
  const f = String(fmt || "").toLowerCase();
  if (f === "epub" || f === "docx" || f === "cbz" || f === "zip" || f === "odt") {
    return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
  }
  if (f === "pdf") {
    const limit = Math.min(bytes.length - 4, 1024);
    for (let j = 0; j <= limit; j++) {
      if (bytes[j] === 0x25 && bytes[j + 1] === 0x50 && bytes[j + 2] === 0x44 && bytes[j + 3] === 0x46) return true;
    }
    return false;
  }
  if (f === "mobi" || f === "azw" || f === "azw3" || f === "prc") {
    if (bytes.length < 68) return false;
    const tag = "BOOKMOBI";
    for (let j = 0; j < tag.length; j++) if (bytes[60 + j] !== tag.charCodeAt(j)) return false;
    return true;
  }
  if (f === "doc") {
    return bytes.length >= 4 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0;
  }
  if (/text\/html|application\/xhtml\+xml|application\/json|application\/xml|text\/xml/i.test(contentType || "")) return false;
  if (f !== "txt") {
    const head = new TextDecoder("utf-8").decode(bytes.subarray(0, Math.min(bytes.length, 64))).trimStart().toLowerCase();
    if (head.startsWith("{") || head.startsWith("<?xml") || head.startsWith("<error")) return false;
  }
  return true;
}

/** Peek-validate a streaming upstream response: read until the
 *  magic can be judged (1 KiB), validate the head, then return
 *  a stream of peeked + rest. { ok:false } = proven invalid
 *  (caller answers honestly, never streams the bad bytes). */
export async function peekValidatedStream(res, fmt, contentType) {
  const reader = res.body && res.body.getReader ? res.body.getReader() : null;
  if (!reader) {
    let bytes;
    try {
      bytes = new Uint8Array(await res.arrayBuffer());
    } catch {
      return { ok: false };
    }
    if (!magicBytesOk(bytes, fmt, contentType)) return { ok: false };
    return { ok: true, body: bytes, length: bytes.length };
  }
  const peeked = [];
  let peekedLen = 0;
  let done = false;
  while (peekedLen < 1024 && !done) {
    const r = await reader.read();
    if (r.done) { done = true; break; }
    if (r.value && r.value.length) { peeked.push(r.value); peekedLen += r.value.length; }
  }
  const head = new Uint8Array(peekedLen);
  { let at = 0; for (const c of peeked) { head.set(c, at); at += c.length; } }
  // A short complete body gets the full check (tail included).
  const valid = done ? magicBytesOk(head, fmt, contentType) : bookHeadOk(head, fmt, contentType);
  if (!valid) {
    try { await reader.cancel(); } catch { /* ignore */ }
    return { ok: false };
  }
  if (done) return { ok: true, body: head, length: head.length };
  const stream = new ReadableStream({
    start(controller) {
      for (const c of peeked) controller.enqueue(c);
    },
    async pull(controller) {
      const r = await reader.read();
      if (r.done) { controller.close(); return; }
      if (r.value) controller.enqueue(r.value);
    },
    cancel() { return reader.cancel(); },
  });
  return { ok: true, body: stream, length: null };
}

/** Safe attachment filename. The book's title IS the filename — kept
 *  as-is, including Arabic/UTF-8 (Resend and Amazon handle UTF-8
 *  attachment names; the filename is what the user sees in the
 *  email/download, and the EPUB's internal title is what the Kindle
 *  displays). Only filesystem/email-unsafe characters are removed:
 *  control characters and / \ : ; < > ? * | ". Whitespace runs
 *  collapse to one space, spaces become underscores, and the stem is
 *  capped at 100 characters. The file is stamped with our brand and
 *  its source — "{title}_RliBook_{lib}" — so the user always knows
 *  it came from RliBook and which library it came from. The generic
 *  rlibook-{lib}-{shortId} name is used only when the title is empty
 *  or has no real characters left after sanitization. */
export function safeFilename(title, lib, id, fmt) {
  const clean = (title || "")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/["/\\:;<>?*|]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "");
  const stem = clean.replace(/ /g, "_").slice(0, 100).replace(/_+$/, "");
  // Brand fingerprint + source, appended to the title.
  const src = String(lib || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 12) || "lib";
  if (stem && /[^\s_.]/.test(stem)) return stem + "_RliBook_" + src + "." + fmt;
  const shortId = String(id || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 12) || "book";
  return "rlibook-" + lib + "-" + shortId + "." + fmt;
}

export async function sha256hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Idempotency key for one (destination + book) send. The identity is
 *  hashed, so no email address or book id ever appears in a KV key.
 *  `bookIdentity` is "lib:id" for OPDS books, "tg:<handle>:<postId>"
 *  for Telegram books. Exported for tests. */
export async function dedupeKeyFor(email, bookIdentity, fmt) {
  const id = await sha256hex(
    String(email).trim().toLowerCase() + "|" + bookIdentity + "|" + String(fmt).toLowerCase(),
  );
  return "stk:dedup:" + id;
}

function b64Encode(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function maskEmail(email) {
  const [local, domain] = String(email).split("@");
  return (local || "").slice(0, 2) + "***@" + (domain || "kindle.com");
}

const CSS = "body{font-family:system-ui,Tahoma,sans-serif;max-width:760px;"
  + "margin:0 auto;padding:1rem;line-height:1.7;color:#1c1c1c;background:#fdfdf8}"
  + "h1{font-size:1.4rem}a{color:#0b5cad}.btn{display:inline-block;padding:.5rem 1rem;"
  + "margin:.3rem 0;border-radius:6px;background:#0b5cad;color:#fff;text-decoration:none;"
  + "font-weight:600}.note{color:#555;font-size:.9rem}"
  + "input{font-size:1rem;padding:.4rem;width:70%}";

function page(title, bodyHtml, status = 200) {
  return new Response("<!DOCTYPE html>\n<html lang=\"ar\" dir=\"rtl\">\n<head>\n"
    + "<meta charset=\"utf-8\">\n"
    + "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n"
    + "<title>" + esc(title) + " — RliBook</title>\n"
    + "<style>" + CSS + "</style>\n</head>\n<body>\n"
    + "<h1>RliBook</h1>\n" + bodyHtml + "\n</body></html>", {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

function emailFormHtml(lib, id, fmt, title, note, extraHidden = "") {
  const q = (v) => esc(v || "");
  return (note ? "<p>" + esc(note) + "</p>\n" : "")
    + "<p>اكتب بريد جهازك (ينتهي بـ <b>@kindle.com</b>) — "
    + "سنرسل الكتاب «" + esc(title || "هذا الكتاب") + "» إليه، وسيظهر في مكتبتك خلال دقائق.</p>\n"
    + "<form method=\"get\" action=\"/api/send-to-kindle\">\n"
    + "<input type=\"hidden\" name=\"lib\" value=\"" + q(lib) + "\">\n"
    + "<input type=\"hidden\" name=\"id\" value=\"" + q(id) + "\">\n"
    + extraHidden
    + "<input type=\"hidden\" name=\"f\" value=\"" + q(fmt) + "\">\n"
    + "<input type=\"hidden\" name=\"t\" value=\"" + q(title) + "\">\n"
    + "<input type=\"email\" name=\"to\" placeholder=\"name@kindle.com\" required> "
    + "<input type=\"submit\" value=\"أرسل لميل قارئي\"></form>\n"
    + "<p class=\"note\">مرة واحدة فقط: أضف <b>" + KINDLE_SENDER + "</b> إلى المرسلين المعتمدين "
    + "في أمازون (amazon.com/myk) — وإلا لن يصل الكتاب. لو سبق وأضفته، لا تفعل شيئاً.</p>\n"
    + "<p class=\"note\"><a href=\"/book?q=" + encodeURIComponent(title || "") + "\">← رجوع إلى صفحة الكتاب</a></p>\n";
}

function emailForm(lib, id, fmt, title, note, extraHidden = "") {
  return page("أرسل لميل قارئي", emailFormHtml(lib, id, fmt, title, note, extraHidden));
}

/** One rate-limit counter: returns { over, counted }. over=true
 *  means the caller is over the limit (and the counter was NOT
 *  incremented); counted=true means this call took one count, so a
 *  later failure in the same request can give it back (see
 *  refundCounter). A corrupt stored value is treated as 0 instead of
 *  failing open without counting. Exact-repeat protection is NOT
 *  this function's job — the dedupe key in onRequest (W4) handles
 *  that before this is called, so a repeat tap never reaches here
 *  and never burns quota. KV has no atomic increment, so two
 *  requests landing in the same millisecond can both pass the check
 *  — the daily caps bound the damage. */
function counterKey(key) {
  return "stk:" + key + ":" + new Date().toISOString().slice(0, 10);
}

async function overLimit(kv, key, limit) {
  const fullKey = counterKey(key);
  let cur = Number((await kv.get(fullKey)) || "0");
  if (!Number.isFinite(cur) || cur < 0) cur = 0;
  if (cur >= limit) return { over: true, counted: false };
  await kv.put(fullKey, String(cur + 1), { expirationTtl: 86400 });
  return { over: false, counted: true };
}

/** Give back one count this request took. A send that FAILS after
 *  the counters were taken (book fetch, Resend) must not burn the
 *  daily quota — otherwise five failed fetches lock the user out for
 *  the day. Best-effort; a race with another request can leave the
 *  count off by one (same KV limitation as the counter itself). */
async function refundCounter(kv, key) {
  try {
    const fullKey = counterKey(key);
    const cur = Number((await kv.get(fullKey)) || "0");
    if (Number.isFinite(cur) && cur > 0) {
      await kv.put(fullKey, String(cur - 1), { expirationTtl: 86400 });
    }
  } catch { /* best-effort */ }
}

/** Queue one send for tomorrow (round 3 — both email providers at
 *  their daily cap). The queue stores the SEND JOB, not the file
 *  bytes: the drain job re-fetches the book from its source and
 *  sends it the next day (a base64 book would not fit one KV value
 *  anyway — 25 MB limit). The key is idempotent per (destination +
 *  book + day): a retry overwrites the same entry, never a second
 *  queue entry. TTL 48 h. Returns false when the put fails. The
 *  drain job is NOT built yet — the queue persists in KV, but
 *  nothing sends it until that job exists (follow-up for the
 *  parent). Exported for tests. */
export async function enqueueTomorrow(kv, job) {
  try {
    const bookIdentity = job.tgHandle
      ? "tg:" + job.tgHandle + ":" + job.tgPostId
      : job.lib + ":" + job.id;
    const id = await sha256hex(
      String(job.to || "").trim().toLowerCase() + "|" + bookIdentity + "|" + String(job.fmt || "").toLowerCase(),
    );
    const day = new Date().toISOString().slice(0, 10);
    await kv.put("stk:queue:" + day + ":" + id, JSON.stringify(job), { expirationTtl: 172800 });
    return true;
  } catch {
    return false;
  }
}

/** Build the signed proxy download URL for one Telegram book, or null
 *  when the proxy is not configured (PROXY_BASE_URL or
 *  PROXY_SIGNING_KEY unset — the proxy is not deployed yet). The token
 *  is the same HMAC scheme the proxy verifies (see dl-token.js
 *  makeToken): 10-minute life, one book. Exported for tests. */
export async function proxyDownloadUrl(env, handle, postId, fmt) {
  const base = (env.PROXY_BASE_URL || "").trim().replace(/\/+$/, "");
  const signingKey = (env.PROXY_SIGNING_KEY || "").trim();
  if (!base || !signingKey) return null;
  const now = Math.floor(Date.now() / 1000);
  const token = await makeToken(signingKey, handle, postId, fmt, 600, now);
  return base + "/dl?h=" + encodeURIComponent(handle)
    + "&p=" + postId
    + "&f=" + encodeURIComponent(fmt)
    + "&t=" + encodeURIComponent(token);
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "GET") {
    return page("خطأ", "<p>هذه الصفحة تعمل برابط GET فقط.</p>", 405);
  }
  const url = new URL(request.url);
  // Opaque dl-proxy arrival (2026-12-15): ?dlp=<token> resolves
  // server-side; h=<channel> never reaches the browser/form.
  const { legacyBookRefRedirect } = await import("./book-ref.js");
  const legacyRedirect = await legacyBookRefRedirect(env, url);
  if (legacyRedirect) return legacyRedirect;
  const dlp = (url.searchParams.get("dlp") || "").trim();
  const params = await dlProxyParams(env, url.searchParams);
  if (!params) {
    return page("انتهى الرابط",
      "<p>انتهت صلاحية هذا الرابط — اطلب الكتاب مجدداً من البوت أو ابحث عنه في الموقع.</p>\n"
      + "<p><a href=\"/\">← الرئيسية</a></p>", 404);
  }
  const lib = (params.get("lib") || "").trim().toLowerCase();
  const id = (params.get("id") || "").trim();
  const fmt = (params.get("f") || "").trim().toLowerCase();
  const dpiChoice = parseDpiParam(params.get("dpi"));
  const title = (params.get("t") || "").trim().slice(0, 200);
  const fp = (params.get("fp") || "").trim()
    // Auto-recognition (2026-11-20): ?fp= wins; otherwise the rlb_fp
    // cookie set by /api/identify — so a reader recognised on the
    // homepage does not have to re-open the book from the catalog.
    || (parseCookies(request.headers.get("Cookie") || "")[COOKIE_NAME] || "").trim();
  const to = (params.get("to") || "").trim().toLowerCase();
  // Telegram books (W6): lib=tg&h=<handle>&p=<post_id> instead of id.
  const isTg = lib === "tg";
  const tgHandle = (params.get("h") || "").trim().replace(/^@+/, "").toLowerCase();
  const tgPostRaw = (params.get("p") || "").trim();
  const tgPostId = /^\d{1,10}$/.test(tgPostRaw) ? Number(tgPostRaw) : null;
  // Hidden form fields that carry the Telegram identity through the
  // typed-email form (the form is a GET back to this same endpoint).
  const bref = (url.searchParams.get("b") || "").trim();
  const formExtra = isTg
    ? (bref
      ? "<input type=\"hidden\" name=\"b\" value=\"" + esc(bref) + "\">\n"
      : dlp
      ? "<input type=\"hidden\" name=\"dlp\" value=\"" + esc(dlp) + "\">\n"
      : "<input type=\"hidden\" name=\"h\" value=\"" + esc(tgHandle) + "\">\n"
        + "<input type=\"hidden\" name=\"p\" value=\"" + esc(tgPostRaw) + "\">\n")
    : "";

  if (isTg) {
    if (!/^[a-z0-9_]{3,64}$/.test(tgHandle) || tgPostId === null) {
      return page("خطأ", "<p>رابط غير صحيح — لا توجد قناة أو منشور تيليجرام.</p>\n"
        + "<p><a href=\"/\">← الرئيسية</a></p>", 400);
    }
  } else if (!LIBS[lib] || !id) {
    return page("خطأ", "<p>رابط غير صحيح — لا توجد مكتبة أو كتاب.</p>\n"
      + "<p><a href=\"/\">← الرئيسية</a></p>", 400);
  }
  if (!SENDABLE_FORMATS.has(fmt)) {
    const direct = resolveAcquisitionUrl(lib, id);
    return page("لا يمكن الإرسال بهذه الصيغة",
      "<p>صيغة هذا الكتاب (" + esc(fmt.toUpperCase() || "?") + ") لا تقبلها خدمة "
      + "الإرسال بالبريد — أمازون أوقفت MOBI/AZW بالبريد في أواخر 2023.</p>\n"
      + (direct
        ? "<p>جرّب <a href=\"" + esc(direct) + "\">التنزيل المباشر</a> (من متصفح عادي أو USB).</p>\n"
        : "")
      + "<p><a href=\"/book?q=" + encodeURIComponent(title) + "\">← رجوع إلى صفحة الكتاب</a></p>", 400);
  }
  if (!env.RLIBOOK_KV) {
    return page("الخدمة غير جاهزة",
      "<p>خدمة الإرسال إلى جهازك غير مهيأة بعد على الخادم (لا يوجد ربط KV).</p>\n"
      + "<p><a href=\"/\">← الرئيسية</a></p>", 503);
  }
  // Hidden gate (owner /hide + owner-hidden sources): a Telegram
  // book the owner removed — per-book `hidden:<handle>:<post_id>`,
  // or its whole source in the flags:all `hiddenSources` list — is
  // never emailed, the same refusal mintTokenForBook gives the
  // download path (isHiddenBook, shared from dl-token.js; a KV
  // error fails closed there). Runs before the destination is
  // resolved and before any dedupe/rate counter, so a refused send
  // burns nothing and shows no email form. (A flag is still only a
  // 🚩 badge — see below; hidden is the removal gate.)
  if (isTg && (await isHiddenBook(env, tgHandle, tgPostId))) {
    return page("غير متاح",
      "<p>هذا الكتاب غير متاح للإرسال من الموقع.</p>\n"
      + "<p><a href=\"/book?q=" + encodeURIComponent(title) + "\">← رجوع إلى البحث</a></p>", 403);
  }
  const resendKey = (env.RESEND_API_KEY || "").trim();
  const brevoKey = (env.BREVO_API_KEY || "").trim();
  const smtp2goKey = (env.SMTP2GO_API_KEY || "").trim();
  if (!resendKey && !brevoKey && !smtp2goKey) {
    return page("الخدمة غير جاهزة",
      "<p>خدمة الإرسال إلى جهازك غير مهيأة بعد على الخادم (لا يوجد مفتاح بريد).</p>\n"
      + "<p><a href=\"/\">← الرئيسية</a></p>", 503);
  }

  // ---- resolve the destination Kindle email -------------------------
  let kindleEmail = null;
  let emailSource = null;
  // The viewer's Telegram id, when the fingerprint resolved (null
  // for a typed-email reader). Hoisted: the Drive visibility gate
  // below needs it after the destination is known.
  let viewerTgId = null;
  if (fp) {
    // A fingerprint is 22 chars; a longer value can never match and
    // would make an oversized KV key — skip the lookup, same result
    // (not found) without touching KV.
    let rec = null;
    try {
      rec = fp.length <= 128 ? await env.RLIBOOK_KV.get("fp:" + fp, "json") : null;
    } catch { rec = null; }
    const tgId = rec && Number.isSafeInteger(rec.tg_id) ? rec.tg_id : null;
    viewerTgId = tgId;
    if (tgId) {
      const stored = await env.RLIBOOK_KV.get("kindle_email:" + tgId);
      if (stored && isKindleEmail(stored)) {
        kindleEmail = stored.trim().toLowerCase();
        emailSource = "fingerprint";
      }
    }
    if (!kindleEmail) {
      return page("لم نجد بريد جهازك",
        "<p>لم نجد بريد جهاز مرتبطاً بهذا الكتالوج.</p>\n"
        + "<p>افتح البوت <a href=\"https://t.me/RliBook_bot\">@RliBook_bot</a> وأرسل بريد جهازك "
        + "الخاص بك (ينتهي بـ @kindle.com)، ثم عُد هنا.</p>\n"
        + "<p>أو اكتب الميل يدوياً الآن:</p>\n"
        + emailFormHtml(lib, id, fmt, title, null, formExtra), 400);
    }
  }
  if (!kindleEmail) {
    if (!to) {
      // No fingerprint and no typed email — show the form.
      return emailForm(lib, id, fmt, title,
        "هذا الكتاب من كتالوج بلا بصمة — اكتب بريد جهازك ليصل إليك.", formExtra);
    }
    if (!isKindleEmail(to)) {
      return emailForm(lib, id, fmt, title,
        "هذا ليس بريد جهاز صحيحاً — يجب أن ينتهي بـ @kindle.com.", formExtra);
    }
    kindleEmail = to;
    emailSource = "typed";
  }

  // No flagged check here (flag policy 2026-12-01): a flag is a
  // 🚩 badge only — a flagged book (Telegram `flag:<handle>:<post>`
  // or Drive `flag:drive:<fileId>`) is emailed like any other book.
  // The keys still exist for the badge; they are just not a send
  // gate any more.

  // ---- Drive visibility gate (WAVE 7) ------------------------------
  // A private/pending Drive library's file can only be emailed by
  // its submitter (pending: + the owner). Public / legacy (no
  // registry row) / unindexed file ids pass through unchanged. The
  // gate runs for every kind="drive" library (drive + khazendar +
  // sahwa + electronic — all four ids are Drive file ids), after
  // the destination is known (the viewer id comes from the
  // fingerprint) and BEFORE the dedupe claim, so a refused book
  // never occupies the window or burns quota. A reader with no
  // fingerprint has no identity, so a private book is refused to
  // them even with a typed email — open the book from the catalog
  // or the bot instead. See driveBookLibrary / driveLibraryAllows
  // for the lookup and the fail-open posture on D1 errors.
  if (LIBS[lib] && LIBS[lib].kind === "drive") {
    const ownerRaw = Number((env.RLIBOOK_OWNER_ID || env.OWNER_TG_ID) || 0);
    const ownerTgId = Number.isSafeInteger(ownerRaw) && ownerRaw > 0 ? ownerRaw : 0;
    const libInfo = await driveBookLibrary(env.TG_D1, id);
    if (!driveLibraryAllows(libInfo, viewerTgId, ownerTgId)) {
      return page("📁 مكتبة خاصة",
        "<p>📁 هذا الكتاب من مكتبة Drive خاصة — الإرسال بالبريد متاح لصاحب المكتبة فقط.</p>\n"
        + "<p>إن كنت صاحب المكتبة، افتح الكتاب من كتالوجك أو من البوت "
        + "<a href=\"https://t.me/RliBook_bot\">@RliBook_bot</a> (ببصمتك).</p>\n"
        + "<p><a href=\"/book?q=" + encodeURIComponent(title) + "\">← رجوع إلى البحث</a></p>\n", 403);
    }
  }

  // ---- idempotency (W4 triple-send fix) ------------------------------
  // The send is a GET with a side effect: a double-tap, a refresh of
  // the confirmation page, or a back-button re-visit re-issues it, and
  // the daily caps (5/day) happily allowed all three through — that is
  // how one tap became three emails on 2026-11-12 (KV counter
  // stk:dest:<sha256>:2026-11-12 read back as "3"). So the FIRST thing
  // after the destination is known — before any rate-limit counter is
  // touched — is a per-(destination + book + format) dedupe key with a
  // short TTL. A repeat inside the window gets the confirmation page
  // again and NO second email. The key is claimed BEFORE the slow
  // book fetch, so the race window is milliseconds, not the seconds
  // the fetch takes. If the send then FAILS (book fetch or Resend),
  // the key is released again (see failPage below) so a real retry
  // is still possible. KV has no atomic compare-and-swap, so two
  // requests landing in the same millisecond could still both pass —
  // that window is ~ms wide and bounded by the daily caps.
  const bookIdentity = isTg ? "tg:" + tgHandle + ":" + tgPostId : lib + ":" + id;
  const dedupeKey = await dedupeKeyFor(kindleEmail, bookIdentity, fmt);
  let dedupeClaimed = false;
  // Rate-limit counts taken by THIS request (set in the rate-limit
  // block below). failPage gives them back when the send fails, so a
  // failed send never burns the daily quota.
  let countedDest = false;
  let countedIp = false;
  let destKey = "";
  let ipKey = "";
  // failPage: an error page AFTER the dedupe claim — release the key
  // so the user can retry this same book (a failed send must not
  // poison the idempotency window), and refund any rate-limit counts
  // this request took.
  const failPage = async (title, bodyHtml, status) => {
    if (dedupeClaimed) {
      try { await env.RLIBOOK_KV.delete(dedupeKey); } catch { /* best-effort */ }
      dedupeClaimed = false;
    }
    if (countedDest) {
      await refundCounter(env.RLIBOOK_KV, destKey);
      countedDest = false;
    }
    if (countedIp) {
      await refundCounter(env.RLIBOOK_KV, ipKey);
      countedIp = false;
    }
    return page(title, bodyHtml, status);
  };
  // queuedPage: the send was QUEUED for tomorrow (both providers at
  // their daily cap). Like failPage it releases the dedupe key — the
  // queue entry itself is idempotent per (destination + book + day),
  // so a retry just overwrites the same entry. Unlike failPage it
  // KEEPS the rate-limit counts: the attempt was made today, and the
  // caps (5/day per destination) bound how many books one user can
  // queue in a day.
  const queuedPage = async (title, bodyHtml, status = 200) => {
    if (dedupeClaimed) {
      try { await env.RLIBOOK_KV.delete(dedupeKey); } catch { /* best-effort */ }
      dedupeClaimed = false;
    }
    return page(title, bodyHtml, status);
  };
  // choicePage: the DPI question (Track 2). Like failPage it releases
  // the dedupe claim and refunds the rate-limit counts — no email has
  // been sent yet, so the size tap that follows is a fresh send.
  const choicePage = async (title, bodyHtml) => {
    if (dedupeClaimed) {
      try { await env.RLIBOOK_KV.delete(dedupeKey); } catch { /* best-effort */ }
      dedupeClaimed = false;
    }
    if (countedDest) {
      await refundCounter(env.RLIBOOK_KV, destKey);
      countedDest = false;
    }
    if (countedIp) {
      await refundCounter(env.RLIBOOK_KV, ipKey);
      countedIp = false;
    }
    return page(title, bodyHtml, 200);
  };
  try {
    if (await env.RLIBOOK_KV.get(dedupeKey)) {
      return page("تم الإرسال",
        "<p>هذا الكتاب أُرسل بالفعل إلى <b>" + esc(maskEmail(kindleEmail)) + "</b> قبل دقائق.</p>\n"
        + "<p>لم نرسله مرة أخرى — تحقق من مكتبتك (وتأكد أن الواي فاي يعمل في جهازك).</p>\n"
        + "<p class=\"note\">إن لم يصل بعد عدة دقائق، تأكد أن <b>" + KINDLE_SENDER + "</b> مضاف إلى المرسلين المعتمدين "
        + "في amazon.com/myk، ثم أعد الإرسال.</p>\n"
        + "<p><a class=\"btn\" href=\"/book?q=" + encodeURIComponent(title) + "\">← رجوع إلى البحث</a></p>\n");
    }
    await env.RLIBOOK_KV.put(dedupeKey, "1", { expirationTtl: DEDUPE_TTL_SECONDS });
    dedupeClaimed = true;
  } catch { /* KV hiccup: fail open, the send proceeds without dedupe */ }

  // ---- rate limits (per destination, then per IP) --------------------
  // Owner exemption (2026-12-05): the owner's own sends skip both
  // counters. The identity is viewerTgId — resolved server-side
  // from the fingerprint registry above — never a client claim. A
  // typed email with no fingerprint has no identity and is never
  // the owner, so it stays capped.
  const ownerRaw = Number((env.RLIBOOK_OWNER_ID || env.OWNER_TG_ID) || 0);
  const isOwner = !!(viewerTgId && Number.isSafeInteger(ownerRaw)
    && ownerRaw > 0 && viewerTgId === ownerRaw);
  if (!isOwner) {
    destKey = "dest:" + (await sha256hex(kindleEmail));
    const destCheck = await overLimit(env.RLIBOOK_KV, destKey, DAILY_PER_DEST);
    if (destCheck.over) {
      return await failPage("تم تجاوز الحد اليومي",
        "<p>أُرسلت 5 كتب اليوم إلى هذا الميل — جرّب مجدداً غداً.</p>\n"
        + "<p><a href=\"/book?q=" + encodeURIComponent(title) + "\">← رجوع إلى صفحة الكتاب</a></p>", 429);
    }
    countedDest = destCheck.counted;
    const ip = (request.headers.get("cf-connecting-ip") || "unknown").trim().slice(0, 64);
    ipKey = "ip:" + ip.replace(/[^A-Za-z0-9.:-]/g, "_");
    const ipCheck = await overLimit(env.RLIBOOK_KV, ipKey, DAILY_PER_IP);
    if (ipCheck.over) {
      return await failPage("تم تجاوز الحد اليومي",
        "<p>أُرسلت كتب كثيرة اليوم من هذا الاتصال — جرّب مجدداً غداً.</p>\n"
        + "<p><a href=\"/book?q=" + encodeURIComponent(title) + "\">← رجوع إلى صفحة الكتاب</a></p>", 429);
    }
    countedIp = ipCheck.counted;
  }

  // ---- fetch the book file ------------------------------------------
  // OPDS books: the acquisition URL (Drive / Hindawi / DOAB). Telegram
  // books (W6): the file bytes from the Block 2 proxy — the endpoint
  // mints a short-lived HMAC token (same scheme as dl-token.js) and
  // fetches <proxy>/dl?h=..&p=..&f=..&t=... . The proxy streams the
  // ORIGINAL format from Telegram, so the same safety as the OPDS
  // path applies below: content-length cap, HTML rejection, magic
  // bytes, 25 MB max. If the proxy is not configured yet
  // (PROXY_BASE_URL or PROXY_SIGNING_KEY unset — the proxy is not
  // deployed), the page says so honestly instead of failing silently.
  let srcUrl;
  if (isTg) {
    srcUrl = await proxyDownloadUrl(env, tgHandle, tgPostId, fmt);
    if (!srcUrl) {
      return await failPage("خدمة الجلب غير مهيأة",
        "<p>خدمة جلب كتب تيليجرام غير مهيأة بعد على الخادم — البروكسي لم يُنشر بعد.</p>\n"
        + "<p>جرّب مجدداً لاحقاً، أو اطلب الكتاب من البوت "
        + "<a href=\"https://t.me/RliBook_bot\">@RliBook_bot</a>.</p>\n", 503);
    }
  } else {
    srcUrl = resolveAcquisitionUrl(lib, id);
    if (!srcUrl) {
      return await failPage("خطأ", "<p>تعذّر تحديد رابط هذا الكتاب.</p>", 400);
    }
  }
  let res;
  try {
    res = await fetch(srcUrl, { headers: { "user-agent": "RliBook-send-to-kindle/1.0" }, redirect: "follow" });
  } catch (e) {
    return await failPage("تعذّر تنزيل الكتاب",
      "<p>تعذّر الوصول إلى مصدر الكتاب الآن — تحقق من الواي فاي وحاول مجدداً.</p>\n"
      + "<p class=\"note\">" + esc(e && e.message ? e.message : "fetch failed") + "</p>", 502);
  }
  if (!res.ok) {
    return await failPage("تعذّر تنزيل الكتاب",
      "<p>مصدر الكتاب ردّ بخطأ (HTTP " + res.status + ") — حاول مجدداً لاحقاً، "
      + "أو نزّل الكتاب من المتصفح العادي عبر USB.</p>", 502);
  }
  const len = Number(res.headers.get("content-length") || "0");
  if (Number.isFinite(len) && len > MAX_FILE_BYTES) {
    return await failPage("الكتاب كبير جداً",
      "<p>حجم هذا الكتاب (" + Math.round(len / 1048576) + " MB) أكبر من حد الإرسال بالبريد (25 MB) — "
      + "نزّله من المتصفح العادي عبر USB.</p>", 413);
  }
  const ctype = (res.headers.get("content-type") || "").toLowerCase();
  if (ctype.includes("text/html")) {
    // Drive's virus-scan warning page / a landing page — not a book.
    return await failPage("تعذّر تنزيل الكتاب",
      "<p>مصدر الكتاب عرض صفحة ويب بدلاً من الملف (غالباً فحص Drive) — "
      + "نزّل الكتاب من المتصفح العادي عبر USB، أو جرّب كتاباً آخر.</p>", 502);
  }
  let bytes;
  try {
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch (e) {
    return await failPage("تعذّر تنزيل الكتاب",
      "<p>انقطع تنزيل الكتاب — حاول مجدداً.</p>", 502);
  }
  if (bytes.length === 0 || bytes.length > MAX_FILE_BYTES) {
    return await failPage("الكتاب كبير جداً",
      "<p>حجم هذا الكتاب أكبر من حد الإرسال بالبريد (25 MB) — نزّله من المتصفح العادي عبر USB.</p>", 413);
  }
  if (!magicBytesOk(bytes, fmt, ctype)) {
    return await failPage("تعذّر تنزيل الكتاب",
      "<p>الملف الذي وصل ليس كتاب " + esc(fmt.toUpperCase()) + " صالحاً — "
      + "حاول مجدداً لاحقاً.</p>", 502);
  }

  // ---- flexible compression: ask first, then shrink (Track 2) --------
  // Asked ONLY when compression would reduce quality: PDF/EPUB, over
  // 1 MB, converter configured (see the rule above). The choice page
  // keeps every original query param and only adds ?dpi=, so the tap
  // re-enters this endpoint as a fresh send. "orig" (or a small /
  // non-PDF/EPUB file, or an unconfigured converter) sends the
  // original bytes with no question.
  let sendBytes = bytes;
  if (!dpiChoice && COMPRESSIBLE_FORMATS.has(fmt) && bytes.length > COMPRESSION_MIN_BYTES && converterConfigured(env)) {
    const choiceUrl = (dpi) => {
      const u = new URL(request.url);
      u.searchParams.set("dpi", dpi);
      return esc(u.pathname + u.search);
    };
    const sizeMb = (bytes.length / 1048576).toFixed(1);
    return await choicePage("ما حجم الكتاب؟",
      "<p>«" + esc(title || "هذا الكتاب") + "» حجمها " + esc(sizeMb) + " MB — بأي حجم أرسلها إلى بريد جهازك؟</p>\n"
      + "<p><a class=\"btn\" href=\"" + choiceUrl("150") + "\">150 DPI — موصى به (جودة كاملة)</a></p>\n"
      + "<p><a class=\"btn\" href=\"" + choiceUrl("100") + "\">100 DPI — ملف أصغر</a></p>\n"
      + "<p><a class=\"btn\" href=\"" + choiceUrl("72") + "\">72 DPI — أصغر ملف</a></p>\n"
      + "<p><a class=\"btn\" href=\"" + choiceUrl("orig") + "\">الملف الأصلي (بدون ضغط)</a></p>\n"
      + "<p class=\"note\">الضغط يصغّر صور الكتاب فقط — النص لا يتغير.</p>\n"
      + "<p><a href=\"/book?q=" + encodeURIComponent(title) + "\">← رجوع إلى صفحة الكتاب</a></p>\n");
  }
  if (typeof dpiChoice === "number") {
    // Fail soft: any /compress failure sends the original bytes.
    const compressed = await compressBookBytes(env, bytes, FORMAT_MIME[fmt] || "application/octet-stream", dpiChoice, fetch);
    if (compressed) sendBytes = compressed;
  }

  // ---- send via Resend, Brevo fallback, SMTP2GO fallback, queue for tomorrow -------
  // Round 4 (see functions/api/email-send.js): Resend is primary;
  // any Resend failure (429 daily cap or anything else) retries the
  // SAME email via Brevo (300/day); any Brevo failure retries it via
  // SMTP2GO (200/day). All three providers at their cap queues the
  // send job for tomorrow (KV, idempotent per destination + book +
  // day) and the user is told so — never silently dropped. A
  // non-capacity failure on all sides is a plain 502 (queueing
  // would not help tomorrow).
  const filename = safeFilename(title, lib, id, fmt);
  const subject = ("RliBook: " + (title || filename)).slice(0, 120);
  const html = "<p>Your book from RliBook is attached.</p>"
    + "<p>كتابك من RliBook مرفق بهذا الميل — سيظهر في مكتبة جهازك خلال دقائق.</p>"
    + "<p>RliBook — Reply. Read. Fly.</p>";
  const sendResult = await sendEmailWithFallback({
    resendApiKey: resendKey,
    brevoApiKey: brevoKey,
    smtp2goApiKey: smtp2goKey,
    resendApiUrl: RESEND_API_URL,
    message: {
      from: RESEND_FROM,
      to: [kindleEmail],
      subject,
      html,
      attachments: [{ filename, content: b64Encode(sendBytes) }],
    },
    senderEmail: KINDLE_SENDER,
    queue: { enqueue: (job) => enqueueTomorrow(env.RLIBOOK_KV, job) },
    queuePayload: {
      kind: "stk",
      to: kindleEmail,
      lib,
      id,
      fmt,
      title,
      tgHandle: isTg ? tgHandle : undefined,
      tgPostId: isTg ? tgPostId : undefined,
      dpi: dpiChoice === null ? undefined : dpiChoice,
      queuedAt: new Date().toISOString(),
    },
  });
  if (!sendResult.ok) {
    if (sendResult.code === "E_QUEUED") {
      // v4.8.49 — email-cap overflow (design B.3): the send is queued
      // for tomorrow, but a Telegram book can reach the reader NOW in
      // their Telegram chat (free, instant, no email quota). The
      // button goes to /api/tg-send with the same identity as this
      // send (lib=tg&h=&p=&f=&t=...&fp=...); the email still arrives
      // tomorrow, and the page says so. OPDS books and readers
      // without a fingerprint get no button (the bot has no chat to
      // send to).
      const tgOverflow = isTg && fp && tgPostId != null
        ? "<p>أو احصل عليه <strong>الآن</strong> في تيليجرام — بدون انتظار:</p>\n"
          + "<p><a class=\"btn\" href=\"/api/tg-send?lib=tg&amp;h=" + encodeURIComponent(tgHandle)
          + "&amp;p=" + encodeURIComponent(String(tgPostId))
          + "&amp;f=" + encodeURIComponent(fmt)
          + "&amp;t=" + encodeURIComponent(title)
          + "&amp;fp=" + encodeURIComponent(fp) + "\">أرسله لي في تيليجرام</a></p>\n"
        : "";
      return await queuedPage("⏳ سيصل غداً",
        "<p>⏳ وصلت خدمات البريد الثلاث إلى الحد اليومي، فأجّلنا إرسال «" + esc(title || filename) + "» إلى "
        + "<b>" + esc(maskEmail(kindleEmail)) + "</b> — سيصل غداً، ولا تحتاج إلى فعل شيء.</p>\n"
        + tgOverflow
        + "<p class=\"note\">تأكد أن <b>" + KINDLE_SENDER + "</b> مضاف إلى المرسلين المعتمدين "
        + "في amazon.com/myk، حتى يصل الكتاب عند إرساله.</p>\n"
        + "<p><a class=\"btn\" href=\"/book?q=" + encodeURIComponent(title) + "\">← رجوع إلى البحث</a></p>\n");
    }
    if (sendResult.code === "E_BOTH_EXHAUSTED") {
      // v4.8.49 — same overflow as E_QUEUED, but here the queue
      // itself refused the send (full / KV error), so NO email is
      // coming tomorrow: Telegram direct-send is the only immediate
      // path, and the page says the email is not queued.
      const tgOverflow = isTg && fp && tgPostId != null
        ? "<p>أو احصل عليه <strong>الآن</strong> في تيليجرام — بدون انتظار:</p>\n"
          + "<p><a class=\"btn\" href=\"/api/tg-send?lib=tg&amp;h=" + encodeURIComponent(tgHandle)
          + "&amp;p=" + encodeURIComponent(String(tgPostId))
          + "&amp;f=" + encodeURIComponent(fmt)
          + "&amp;t=" + encodeURIComponent(title)
          + "&amp;fp=" + encodeURIComponent(fp) + "\">أرسله لي في تيليجرام</a></p>\n"
        : "";
      return await failPage("تعذّر الإرسال",
        "<p>وصلت خدمات البريد الثلاث إلى الحد اليومي — جرّب مجدداً غداً.</p>\n"
        + tgOverflow
        + "<p><a href=\"/book?q=" + encodeURIComponent(title) + "\">← رجوع إلى صفحة الكتاب</a></p>", 502);
    }
    return await failPage("تعذّر الإرسال",
      "<p>خدمة البريد رفضت الإرسال (" + esc(sendResult.message || "خطأ غير معروف") + ") — حاول مجدداً لاحقاً.</p>", 502);
  }

  // Email → private-books sync (2026-12-01): the emailed book is
  // recorded in priv:<tg_id> (idempotent on the book key,
  // best-effort — a KV failure never fails the confirmation page),
  // so it shows in "My Private Books" (KOReader OPDS private feed,
  // /kindle/private, catalog file menu) with a download link.
  // Only when the reader is identified by fingerprint (viewerTgId):
  // a typed-email reader has no Telegram identity to record under.
  // A queued send (E_QUEUED above) is NOT recorded — the drain
  // re-sends it later and carries no book identity (known gap,
  // see the sync report). The Telegram post URL is stored, never
  // the signed proxy URL (it expires in 10 minutes and would leak
  // a token into KV).
  if (viewerTgId) {
    const record = isTg
      ? buildPrivateBookRecord({
          title: title || "Book",
          author: null,
          source: "Telegram",
          kind: "tg",
          ext: fmt,
          url: "https://t.me/" + tgHandle + "/" + tgPostId,
          fileName: filename,
          tgHandle,
          tgPostId,
          format: fmt,
        })
      : buildPrivateBookRecord({
          title: title || "Book",
          author: null,
          source: (LIBS[lib] && LIBS[lib].label) || lib,
          kind: "opds",
          ext: fmt,
          url: srcUrl,
          fileName: filename,
          lib,
          id,
          driveId: LIBS[lib] && LIBS[lib].kind === "drive" ? id : undefined,
          format: fmt,
        });
    await recordPrivateBook(env.RLIBOOK_KV, viewerTgId, record);
  }

  return page("تم الإرسال",
    "<p>تم إرسال «" + esc(title || filename) + "» إلى <b>" + esc(maskEmail(kindleEmail)) + "</b>.</p>\n"
    + "<p>تأكد أن الواي فاي يعمل في جهازك — سيظهر الكتاب في مكتبتك خلال دقائق "
    + "(أمازون تحوّل EPUB إلى صيغة مناسبة لجهازك عند الاستلام).</p>\n"
    + "<p class=\"note\">إن لم يصل: تأكد أن <b>" + KINDLE_SENDER + "</b> مضاف إلى المرسلين المعتمدين "
    + "في amazon.com/myk، ثم أعد الإرسال.</p>\n"
    + "<p><a class=\"btn\" href=\"/book?q=" + encodeURIComponent(title) + "\">← رجوع إلى البحث</a></p>\n"
    + "<p><a href=\"/\">الرئيسية</a></p>\n");
}
