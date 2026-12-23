// Cloudflare Pages Function: browser download route that serves
// Telegram books WITHOUT the download proxy when it can
// (2026-12-15). Route: GET /api/bot-dl?t=<download token>
//
//   GET /api/bot-dl?t=v1....  -> 200/206, the book bytes
//     (attachment, Range honoured), 403 bad/expired token or
//     hidden book, 404 book gone upstream, 429 proxy rate limit,
//     503 explicit degraded text (see below).
//
// WHY: the download proxy is a free host on a manual renewal
// cycle; when it dies, every browser/KOReader download died with
// it behind an opaque browser error. The bot already caches
// Telegram file_ids in KV (`tgfile3:<handle>:<post>:<fmt>`, same
// RLIBOOK_KV), and the Bot API can download files up to 20 MB —
// so for cached books <= 20 MiB this route streams straight from
// api.telegram.org, no proxy involved. Anything else (no cache,
// file over the Bot API limit, Bot API failure) falls back to
// the proxy exactly as before, Range included (the proxy now
// answers 206). If the proxy is ALSO unreachable / 5xx, the
// answer is an explicit 503 degraded page (Arabic + English)
// saying large-book browser downloads are temporarily down and
// in-Telegram sending still works — never an opaque error.
//
// The token is the SAME v1 download token mintTokenForBook mints
// (dl-token.js verifyDownloadToken): single-book, short-lived,
// identity inside the signed payload, so this route needs no
// h/p/f params and no channel handle ever appears in the URL.
// mintTokenForBook points Telegram-book `url`s here; the /k/
// short link 302s to this route, and /api/opds-dl (KOReader)
// shares fetchBookUpstream below so both paths behave alike.
//
// Env: PROXY_SIGNING_KEY (required, token verify + proxy token),
//   TELEGRAM_BOT_TOKEN (optional — without it only the proxy
//   path runs), PROXY_BASE_URL (optional when the Bot API path
//   can serve; minting refuses only when neither path exists).
// KV: RLIBOOK_KV (tgfile3 cache + hidden re-check).
// D1: TG_D1 (optional — title/author for the filename only).

import {
  verifyDownloadToken,
  isHiddenBook,
  makeToken,
} from "./dl-token.js";
import { mimeForPrivateFormat } from "./private-books.js";
import { downloadsKilled } from "./download-guard.js";
import { peekValidatedStream } from "./send-to-kindle.js";

/** Bot API getFile download ceiling: 20 MB. Files over this can
 *  only come through the proxy (MTProto). */
export const BOT_API_MAX_BYTES = 20 * 1024 * 1024;

const DEFAULT_TTL_SECONDS = 600;

function clampTtl(env) {
  let ttl = Number((env && env.PROXY_TOKEN_TTL_SECONDS) || DEFAULT_TTL_SECONDS);
  if (!Number.isFinite(ttl)) ttl = DEFAULT_TTL_SECONDS;
  return Math.max(60, Math.min(3600, Math.floor(ttl)));
}

/** ASCII filename for Content-Disposition: the unified
 *  "[RliBook] Title - Author.ext" name, ASCII-slugged
 *  (Content-Disposition filenames must survive old readers, so
 *  non-ASCII titles slug to empty and fall back to book-<id>).
 *  Moved here from opds-dl.js (which re-exports it as
 *  downloadFilename) so both download routes name files alike. */
export function bookFilename(title, id, fmt, author) {
  const slug = String(title || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  const authorSlug = String(author || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const base = slug || "book-" + id;
  const name = authorSlug ? base + " - " + authorSlug : base;
  return "[RliBook] " + name + "." + fmt;
}

/** The explicit degraded answer (proxy dead + Bot API cannot
 *  serve this book): plain Arabic + English, says what still
 *  works, links the bot. 503 + Retry-After so browsers/readers
 *  treat it as temporary. Exported for opds-dl + tests. */
export function degradedResponse() {
  const body =
    "تحميل الكتب الكبيرة من المتصفح متوقف مؤقتًا.\n" +
    "الإرسال داخل تيليجرام يعمل كالمعتاد — اطلب الكتاب من البوت: https://t.me/RliBook_bot\n" +
    "\n" +
    "Browser download of large books is temporarily unavailable.\n" +
    "Sending inside Telegram still works — get the book from the bot: https://t.me/RliBook_bot\n";
  return new Response(body, {
    status: 503,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": "600",
    },
  });
}

function text(status, body) {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

/** Try the Bot API path. Returns the upstream Response (200/206,
 *  or 416 for an unsatisfiable Range) or null when this path
 *  cannot serve the book for ANY reason — no bot token, no KV
 *  cache entry, getFile failure, file over 20 MiB, download
 *  failure — so the caller falls back to the proxy. The bot
 *  token rides in the api.telegram.org URL server-side only and
 *  is never logged or returned. */
async function fetchViaBotApi(env, handle, postId, fmt, range) {
  const botToken = (env.TELEGRAM_BOT_TOKEN || "").trim();
  const kv = env && env.RLIBOOK_KV;
  if (!botToken || !kv || typeof kv.get !== "function") return null;
  let fileId;
  try {
    // tgfile3 = content-validated cache (2026-12-23 audit);
    // tgfile2 legacy entries were cached before validation
    // existed and are only served behind the callers'
    // peek-validation of the streamed bytes.
    fileId = await kv.get(`tgfile3:${handle}:${postId}:${fmt}`);
    if (!fileId) fileId = await kv.get(`tgfile2:${handle}:${postId}:${fmt}`);
  } catch {
    return null;
  }
  if (!fileId || typeof fileId !== "string") return null;
  let meta;
  try {
    const r = await fetch(
      "https://api.telegram.org/bot" + botToken +
        "/getFile?file_id=" + encodeURIComponent(fileId),
    );
    if (!r.ok) return null;
    meta = await r.json();
  } catch {
    return null;
  }
  const file = meta && meta.ok ? meta.result : null;
  if (!file || !file.file_path) return null;
  const size = Number(file.file_size);
  if (Number.isFinite(size) && size > BOT_API_MAX_BYTES) return null;
  try {
    const headers = {};
    if (range) headers.range = range;
    const res = await fetch(
      "https://api.telegram.org/file/bot" + botToken + "/" + file.file_path,
      { headers },
    );
    if (res.status === 200 || res.status === 206 || res.status === 416) return res;
    return null;
  } catch {
    return null;
  }
}

/** Fetch one Telegram book's bytes upstream: Bot API first
 *  (cached file_id, <= 20 MiB, no proxy), proxy fallback (Range
 *  forwarded, one retry on a transient 502/503/504/network
 *  failure BEFORE any byte streams — the proxy token is still
 *  inside its life). Returns:
 *    { ok: true, res, via: "bot" | "proxy" }  res is 200/206/416
 *    { ok: false, status: 404 }  proxy says the book is gone
 *    { ok: false, status: 429 }  proxy rate limit
 *    { ok: false, status: 503, degraded: true }
 *      neither path can serve (proxy unconfigured / dead / 5xx)
 *  Shared by /api/bot-dl (browser) and /api/opds-dl (KOReader)
 *  so both degrade identically. `range` is the client's Range
 *  header value or null; pass null when the caller needs the
 *  whole file (compression). */
export async function fetchBookUpstream(env, { handle, postId, fmt, signingKey, range }) {
  const botRes = await fetchViaBotApi(env, handle, postId, fmt, range || null);
  if (botRes) return { ok: true, res: botRes, via: "bot" };

  const base = (env.PROXY_BASE_URL || "").trim().replace(/\/+$/, "");
  if (!base) return { ok: false, status: 503, degraded: true };
  const now = Math.floor(Date.now() / 1000);
  const proxyToken = await makeToken(signingKey, handle, postId, fmt, clampTtl(env), now);
  const dlUrl =
    `${base}/dl?h=${encodeURIComponent(handle)}&p=${postId}` +
    `&f=${encodeURIComponent(fmt)}&t=${encodeURIComponent(proxyToken)}`;
  let res = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const headers = {};
      if (range) headers.range = range;
      res = await fetch(dlUrl, { headers });
    } catch (e) {
      console.warn("[bot-dl] proxy fetch failed:", e && e.message);
      res = null;
    }
    if (res && res.status !== 502 && res.status !== 503 && res.status !== 504) break;
    if (attempt === 0) await new Promise((r) => setTimeout(r, 400));
  }
  if (!res) return { ok: false, status: 503, degraded: true };
  if (res.status === 200 || res.status === 206 || res.status === 416) {
    return { ok: true, res, via: "proxy" };
  }
  if (res.status === 404) return { ok: false, status: 404 };
  if (res.status === 429) return { ok: false, status: 429 };
  // Any other proxy answer (5xx after the retry, unexpected 4xx)
  // is the degraded state, stated plainly — not an opaque 502.
  return { ok: false, status: 503, degraded: true };
}

/** Response headers for a streamed book: MIME, attachment name,
 *  no-store, Range contract (both upstreams answer 206 now), and
 *  the upstream length / content-range when present. */
export function bookStreamHeaders(fmt, filename, upstreamRes, via) {
  const headers = {
    "content-type": mimeForPrivateFormat(fmt),
    "content-disposition": 'attachment; filename="' + filename + '"',
    "cache-control": "no-store",
    "accept-ranges": "bytes",
  };
  // Observability only (which upstream served: bot | proxy) —
  // lets live checks prove the Bot API path without guessing.
  if (via) headers["x-rlibook-via"] = via;
  const get = upstreamRes && upstreamRes.headers && upstreamRes.headers.get
    ? (n) => upstreamRes.headers.get(n)
    : () => null;
  const len = get("content-length");
  if (len) headers["content-length"] = len;
  const cr = get("content-range");
  if (cr) headers["content-range"] = cr;
  return headers;
}

/** Title/author for the filename from D1 by the canonical
 *  t.me/<handle>/<post> url. Any miss (no D1, no row, error)
 *  returns nulls and the caller uses the safe book-<post> name —
 *  a filename lookup must never fail a download. */
async function bookTitleAuthor(env, handle, postId) {
  const db = env && env.TG_D1;
  if (!db || typeof db.prepare !== "function") return { title: null, author: null };
  try {
    const row = await db.prepare(
      "SELECT title, author FROM books WHERE url = ? LIMIT 1",
    ).bind(`https://t.me/${handle}/${postId}`).first();
    if (!row) return { title: null, author: null };
    return { title: row.title || null, author: row.author || null };
  } catch {
    return { title: null, author: null };
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "GET") {
    return text(405, "method_not_allowed");
  }
  const url = new URL(request.url);
  const token = url.searchParams.get("t") || "";
  const signingKey = (env.PROXY_SIGNING_KEY || "").trim();
  if (!signingKey) {
    return text(503, "not_configured");
  }
  const book = await verifyDownloadToken(signingKey, token);
  if (!book) {
    return text(403, "bad_token");
  }
  // Owner-hidden re-check (a book hidden after the mint must not
  // download). A flag is NOT a gate (badge only, 2026-12-01).
  if (await isHiddenBook(env, book.handle, book.postId)) {
    return text(403, "hidden");
  }
  if (await downloadsKilled(env)) return text(503, "downloads_paused");
  // No per-request rate/quota/slot guard here (unlike opds-dl):
  // the mint already paid the caps, the token is single-book and
  // short-lived, and a Range download is legitimately several
  // GETs — guarding each would burn quota per chunk.
  const upstream = await fetchBookUpstream(env, {
    handle: book.handle,
    postId: book.postId,
    fmt: book.fmt,
    signingKey,
    range: request.headers.get("range"),
  });
  if (!upstream.ok) {
    if (upstream.degraded) return degradedResponse();
    if (upstream.status === 404) return text(404, "not_found");
    return text(429, "too_many_requests");
  }
  const { title, author } = await bookTitleAuthor(env, book.handle, book.postId);
  const filename = bookFilename(title, book.postId, book.fmt, author);
  const headers = bookStreamHeaders(book.fmt, filename, upstream.res, upstream.via);
  // Content gate (2026-12-23 audit): full-body answers are
  // peek-validated — an HTML error page upstream (or a poisoned
  // pre-validation cache entry) is an honest 502, never a
  // corrupt book file. Mid-file Range answers cannot be
  // head-validated and stream as-is.
  if (upstream.res.status === 200) {
    const peeked = await peekValidatedStream(
      upstream.res, book.fmt,
      upstream.res.headers && upstream.res.headers.get
        ? upstream.res.headers.get("content-type") : null);
    if (!peeked.ok) {
      return text(502, "المصدر لم يعطنا ملف كتاب صالحاً — جرّب لاحقاً أو اختر نسخة أخرى.");
    }
    if (peeked.length !== null) headers["content-length"] = String(peeked.length);
    return new Response(peeked.body, { status: 200, headers });
  }
  return new Response(upstream.res.body, {
    status: upstream.res.status,
    headers,
  });
}
