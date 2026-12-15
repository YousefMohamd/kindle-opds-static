// Cloudflare Pages Function: OPDS direct-download route (KOReader
// fix A, RliBook, 2026-12-01).
// Route: GET /api/opds-dl?id=<d1 book id>&f=<format>&t=<token>
//
//   GET /api/opds-dl?id=1042&f=epub&t=v1....
//     -> 200, the book bytes (Content-Type = the book MIME,
//        Content-Disposition attachment), streamed from the
//        download proxy. 400 bad params, 403 bad/expired token or
//        hidden book, 404 unknown id / wrong format / no file,
//        429 proxy rate limit, 502 proxy fetch failed, 503 proxy
//        or signing key not configured.
//
// WHY THIS ROUTE EXISTS: the OPDS Telegram feed
// (functions/opds/[[fp]].js /telegram) lists EVERY Telegram book
// newest-first, but until now it carried NO acquisition link: every
// direct download route embeds the channel handle (/kindle/get,
// the proxy /dl?h=, the bot deep link), and the feed must never
// leak channel names. This route is the handle-free acquisition
// endpoint: the feed mints a per-book token for the D1 row id
// (makeOpdsDlToken in functions/api/dl-token.js — the payload
// carries ONLY the numeric id + format + purpose, never the
// handle, not even inside the base64url payload), and this route
// resolves the id to handle/post server-side, mints the real
// proxy token itself, and streams the bytes back.
//
// WHY STREAMING, NOT A 302: the obvious design is "validate the
// token and 302 to the signed proxy URL" — but KOReader's
// 302-following inside OPDS acquisition is UNTESTED (see the
// fallback note in functions/k/[code].js: no KOReader device is
// available here). A 302 KOReader does not follow is a dead
// download with no fallback and no error the user can act on.
// This route instead answers the acquisition GET with the bytes
// themselves (one plain GET, correct MIME + filename), so there
// is nothing for KOReader to follow. The cost is one server-side
// fetch through the proxy per download (the proxy still enforces
// its own per-IP rate limit and the token's 10-minute life); the
// proxy itself needs NO change — it already verifies the numeric
// (h, p, f) token this route mints (app/tokens.py verify_token),
// the same token functions/api/private-books.js mints today.
//
// TOKEN (makeOpdsDlToken / verifyOpdsDlToken, dl-token.js):
//   payload = {"exp":N,"f":"epub","id":1042,"k":"opds-dl"}
//   token = "v1." + base64url(payload) + "." +
//           base64url(HMAC-SHA256(PROXY_SIGNING_KEY, payload_b64))
// The "k":"opds-dl" purpose field makes it useless as a proxy
// download token (no h/p) and as a reader token (k:"read").
// Single-book, short-lived (PROXY_TOKEN_TTL_SECONDS, default
// 600, clamped 60..3600 — minted at feed-render time, so a feed
// left open longer than the TTL needs a re-open; same limit as
// the private feed's render-time minting).
//
// GATES (in order): bad params -> 400; signing key unset -> 503;
// bad/expired token -> 403; unknown id / non-Telegram kind /
// format mismatch -> 404; owner-hidden book -> 403 (re-checked
// here, because a book hidden AFTER the feed was rendered must
// not download — the feed's own exclusion is render-time only).
// A FLAG is NOT a gate (flag policy 2026-12-01: 🚩/► is a badge
// only — flagged books download like any other; the feed already
// excludes flagged rows at render time, and this route does not
// re-impose it). Proxy base unset -> 503; proxy 404/429 pass
// through as 404/429; any other proxy failure -> 502.
//
// COMPRESSION (Item 1, 2026-12-01): ?dpi=150|100|72 asks for a
// compressed copy (the feed offers it only when the DPI rule
// matches: PDF/EPUB, over 1 MB or unknown size, converter
// configured — same rule as the bot). The route buffers the
// original (≤10 MB, the converter max), POSTs it to the
// converter-lite /compress endpoint, and streams the compressed
// bytes back; ANY failure (converter down, error, empty, bad
// magic, oversized) serves the ORIGINAL bytes instead — the
// download never fails because of compression. ?dpi=orig (or
// absent / invalid, or a non-PDF/EPUB format, or an unconfigured
// converter) streams the original exactly as before.
//
// Env (same values as the token issuer):
//   PROXY_SIGNING_KEY (required) — same value as the proxy's.
//   PROXY_BASE_URL    (required) — e.g. https://<proxy>/.
//   PROXY_TOKEN_TTL_SECONDS (optional, default 600)
// D1 binding: TG_D1 (the catalog books table). KV binding:
//   RLIBOOK_KV (optional — only for the hidden re-check; without
//   it the check reads as "not hidden", like isHiddenBook).

import {
  ALLOWED_FORMATS,
  isHiddenBook,
  makeToken,
  verifyOpdsDlToken,
} from "./dl-token.js";
import { mimeForPrivateFormat } from "./private-books.js";
import { downloadsKilled, takeIpRate, takeGlobalQuota, acquireStreamSlot } from "./download-guard.js";
import {
  compressBookBytes,
  converterConfigured,
  magicBytesOk,
  parseDpiParam,
} from "./send-to-kindle.js";

const DEFAULT_TTL_SECONDS = 600;

// Converter max input (same as functions/api/convert-book.js
// CONVERT_MAX_INPUT_BYTES): a larger original is served as-is,
// never compressed — the converter would refuse it anyway.
export const COMPRESS_MAX_INPUT_BYTES = 10 * 1024 * 1024;

// Same shape as functions/opds/[[fp]].js parseTelegramPostUrl —
// the D1 `url` for a Telegram book is always a t.me post URL.
// Used ONLY to recover handle/post server-side; neither ever
// reaches the response.
const TG_POST_RE = /^https:\/\/t\.me\/([A-Za-z0-9_-]{3,64})\/(\d{1,10})$/;

function clampTtl(env) {
  let ttl = Number((env && env.PROXY_TOKEN_TTL_SECONDS) || DEFAULT_TTL_SECONDS);
  if (!Number.isFinite(ttl)) ttl = DEFAULT_TTL_SECONDS;
  return Math.max(60, Math.min(3600, Math.floor(ttl)));
}

/** ASCII filename for Content-Disposition (§26, 2026-12-06): the
 *  unified "[RliBook] Title - Author.ext" name, ASCII-slugged
 *  (Content-Disposition filenames must survive old readers, so
 *  non-ASCII titles slug to empty and fall back to book-<id>).
 *  Exported for tests. */
export function downloadFilename(title, id, fmt, author) {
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

function text(status, body) {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "GET") {
    return text(405, "method_not_allowed");
  }
  const url = new URL(request.url);
  const idRaw = (url.searchParams.get("id") || "").trim();
  const fmt = (url.searchParams.get("f") || "").trim().toLowerCase();
  const token = url.searchParams.get("t") || "";
  // Compression choice (Item 1, 2026-12-01): ?dpi=150|100|72|orig
  // (same param shape as the email choice page). Absent / invalid /
  // "orig" = the original bytes, exactly as before; a numeric dpi
  // is honoured only for PDF/EPUB with the converter configured,
  // and ANY /compress failure serves the original bytes instead —
  // compression never breaks a download. A tampered dpi can never
  // smuggle another value (parseDpiParam allows only 150/100/72).
  const dpiChoice = parseDpiParam(url.searchParams.get("dpi"));
  if (!/^\d{1,10}$/.test(idRaw) || !ALLOWED_FORMATS.has(fmt) || !token) {
    return text(400, "bad_params");
  }
  const bookId = Number(idRaw);
  if (!Number.isSafeInteger(bookId) || bookId < 1) {
    return text(400, "bad_params");
  }
  const signingKey = (env.PROXY_SIGNING_KEY || "").trim();
  if (!signingKey) {
    return text(503, "not_configured");
  }
  if (!(await verifyOpdsDlToken(signingKey, token, bookId, fmt))) {
    return text(403, "bad_token");
  }
  const db = env && env.TG_D1;
  if (!db) {
    return text(503, "telegram feed unavailable: D1 not configured");
  }
  let row;
  try {
    row = await db
      .prepare(
        "SELECT id, title, author, url, ext FROM books" +
          " WHERE id = ? AND kind IN ('channel', 'group') LIMIT 1",
      )
      .bind(bookId)
      .first();
  } catch (e) {
    console.warn("[opds-dl] D1 lookup failed:", e && e.message);
    return text(500, "lookup_failed");
  }
  if (!row) {
    return text(404, "not_found");
  }
  const ext = String(row.ext || "").trim().toLowerCase();
  if (ext !== fmt) {
    return text(404, "not_found");
  }
  const parsed = TG_POST_RE.exec(row.url || "");
  if (!parsed) {
    return text(404, "not_found");
  }
  const handle = parsed[1].toLowerCase();
  const postId = Number(parsed[2]);
  if (!Number.isSafeInteger(postId) || postId < 1) {
    return text(404, "not_found");
  }
  // Owner-hidden re-check (render-time exclusion is not enough —
  // the book may have been hidden after the feed was rendered).
  // A flag is NOT checked here (badge only, flag policy 2026-12-01).
  if (await isHiddenBook(env, handle, postId)) {
    return text(403, "hidden");
  }
  // Download-path protection (2026-12-15): kill switch, per-IP
  // minute rate, global daily quota, concurrency slot. KOReader
  // cannot solve Turnstile, so these are its abuse floor.
  if (await downloadsKilled(env)) return text(503, "downloads_paused");
  const clientIp = request.headers.get("cf-connecting-ip") || "unknown";
  if (!(await takeIpRate(env, clientIp))) return text(429, "rate_limited");
  if (!(await takeGlobalQuota(env))) return text(429, "daily_quota");
  const releaseSlot = await acquireStreamSlot(env);
  if (!releaseSlot) return text(429, "too_many_concurrent");
  const base = (env.PROXY_BASE_URL || "").trim().replace(/\/+$/, "");
  if (!base) {
    await releaseSlot();
    return text(503, "proxy_not_configured");
  }
  const ttl = clampTtl(env);
  const now = Math.floor(Date.now() / 1000);
  const proxyToken = await makeToken(signingKey, handle, postId, fmt, ttl, now);
  const dlUrl =
    `${base}/dl?h=${encodeURIComponent(handle)}&p=${postId}` +
    `&f=${encodeURIComponent(fmt)}&t=${encodeURIComponent(proxyToken)}`;
  // One retry on a transient proxy failure (2026-12-15): the proxy
  // is slow (~0.67MB/s) and has no Range/resume, so a dropped
  // CONNECT costs the whole download; a single re-try BEFORE any
  // byte is streamed (same signed URL, token still inside its
  // 10-min life) rescues the common hiccup. Never retries
  // 404/429 (real answers) and never retries mid-stream (bytes
  // already sent cannot be unsent — that stays a re-open).
  let res;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      res = await fetch(dlUrl);
    } catch (e) {
      console.warn("[opds-dl] proxy fetch failed:", e && e.message);
      res = null;
    }
    if (res && res.status !== 502 && res.status !== 503 && res.status !== 504) break;
    if (attempt === 0) await new Promise((r) => setTimeout(r, 400));
  }
  if (!res) {
    await releaseSlot();
    return text(502, "proxy_fetch_failed");
  }
  if (!res.ok) {
    await releaseSlot();
    if (res.status === 404) return text(404, "not_found");
    if (res.status === 429) return text(429, "too_many_requests");
    return text(502, "proxy_fetch_failed");
  }

  // Release the concurrency slot when the stream finishes.
  const withSlot = (body) => {
    if (!body || typeof body.pipeThrough !== "function") {
      releaseSlot();
      return body;
    }
    return body.pipeThrough(new TransformStream({
      flush() { releaseSlot(); },
    }));
  };
  const outHeaders = {
    "content-type": mimeForPrivateFormat(fmt),
    "content-disposition": 'attachment; filename="' + downloadFilename(row.title, bookId, fmt, row.author) + '"',
    "cache-control": "no-store",
    // Honest progress contract: the proxy ignores Range, so no
    // resume exists — say so instead of letting readers retry
    // range requests that restart from byte 0.
    "accept-ranges": "none",
  };
  const len = res.headers && res.headers.get ? res.headers.get("content-length") : null;
  // No compression asked (or not compressible / not configured):
  // stream the original bytes exactly as before — no buffering.
  const wantCompress = typeof dpiChoice === "number"
    && (fmt === "pdf" || fmt === "epub")
    && converterConfigured(env);
  if (!wantCompress) {
    if (len) outHeaders["content-length"] = len;
    return new Response(withSlot(res.body), { status: 200, headers: outHeaders });
  }
  // Compression asked: the original must be buffered to compress
  // it, so a declared size over the converter max serves the
  // original stream untouched (no buffer, no failed attempt).
  const declared = Number(len);
  if (Number.isFinite(declared) && declared > COMPRESS_MAX_INPUT_BYTES) {
    if (len) outHeaders["content-length"] = len;
    return new Response(withSlot(res.body), { status: 200, headers: outHeaders });
  }
  let bytes;
  try {
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch (e) {
    console.warn("[opds-dl] proxy read failed:", e && e.message);
    await releaseSlot();
    return text(502, "proxy_fetch_failed");
  }
  // Soft-fail to the original bytes on EVERY compression-side
  // problem: oversized, bad magic, converter down / error / empty.
  // The user still gets the book, at its original size.
  const serveOriginal = () => {
    releaseSlot();
    outHeaders["content-length"] = String(bytes.length);
    return new Response(bytes, { status: 200, headers: outHeaders });
  };
  if (bytes.length === 0 || bytes.length > COMPRESS_MAX_INPUT_BYTES) return serveOriginal();
  if (!magicBytesOk(bytes, fmt)) return serveOriginal();
  const compressed = await compressBookBytes(env, bytes, mimeForPrivateFormat(fmt), dpiChoice);
  if (!compressed) return serveOriginal();
  const savedPct = bytes.length
    ? ((100 * (bytes.length - compressed.length)) / bytes.length).toFixed(1)
    : "0.0";
  outHeaders["content-length"] = String(compressed.length);
  outHeaders["X-Compress-Saved-Pct"] = savedPct;
  await releaseSlot();
  return new Response(compressed, { status: 200, headers: outHeaders });
}