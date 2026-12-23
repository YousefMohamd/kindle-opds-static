// Cloudflare Pages Function: OPDS direct-download route (KOReader
// fix A, RliBook, 2026-12-01).
// Route: GET /api/opds-dl?id=<d1 book id>&f=<format>&t=<token>
//
//   GET /api/opds-dl?id=1042&f=epub&t=v1....
//     -> 200, the book bytes (Content-Type = the book MIME,
//        Content-Disposition attachment), streamed from the
//        download proxy. 400 bad params, 403 bad/expired token or
//        hidden book, 404 unknown id / wrong format / no file,
//        429 proxy rate limit, 503 explicit degraded text when
//        neither the Bot API (cached <=20MiB) nor the proxy can
//        serve, or signing key not configured. Range is
//        forwarded upstream and 206/content-range pass through.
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
// re-impose it). Upstream: Bot API first (cached tgfile2,
// <=20MiB), proxy fallback; proxy 404/429 pass through as
// 404/429; proxy dead/5xx/unconfigured with no Bot API path ->
// explicit degraded 503 (bot-dl.js degradedResponse).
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
//   PROXY_BASE_URL    (fallback upstream) — e.g. https://<proxy>/.
//   TELEGRAM_BOT_TOKEN (optional — enables the Bot API path).
//   PROXY_TOKEN_TTL_SECONDS (optional, default 600)
// D1 binding: TG_D1 (the catalog books table). KV binding:
//   RLIBOOK_KV (optional — only for the hidden re-check; without
//   it the check reads as "not hidden", like isHiddenBook).

import {
  ALLOWED_FORMATS,
  isHiddenBook,
  verifyOpdsDlToken,
} from "./dl-token.js";
import {
  bookFilename,
  bookStreamHeaders,
  degradedResponse,
  fetchBookUpstream,
} from "./bot-dl.js";
import { mimeForPrivateFormat } from "./private-books.js";
import { guardStream } from "./download-guard.js";
import {
  compressBookBytes,
  converterConfigured,
  magicBytesOk,
  parseDpiParam,
  peekValidatedStream,
} from "./send-to-kindle.js";

/** ASCII filename for Content-Disposition (§26, 2026-12-06) —
 *  shared with /api/bot-dl (bookFilename there), re-exported
 *  under its old name for tests/callers. */
export const downloadFilename = bookFilename;

// Converter max input (same as functions/api/convert-book.js
// CONVERT_MAX_INPUT_BYTES): a larger original is served as-is,
// never compressed — the converter would refuse it anyway.
export const COMPRESS_MAX_INPUT_BYTES = 10 * 1024 * 1024;

// Same shape as functions/opds/[[fp]].js parseTelegramPostUrl —
// the D1 `url` for a Telegram book is always a t.me post URL.
// Used ONLY to recover handle/post server-side; neither ever
// reaches the response.
const TG_POST_RE = /^https:\/\/t\.me\/([A-Za-z0-9_-]{3,64})\/(\d{1,10})$/;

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
  // Download-path protection (2026-12-15): kill switch, then
  // per-IP minute rate + global daily quota + concurrency slot
  // atomically in the bot Durable Object (KV fallback only when
  // the guard endpoint is unreachable). KOReader cannot solve
  // Turnstile, so these are its abuse floor.
  const clientIp = request.headers.get("cf-connecting-ip") || "unknown";
  const streamGuard = await guardStream(env, { ip: clientIp });
  if (!streamGuard.release) return text(streamGuard.status, streamGuard.error);
  const releaseSlot = streamGuard.release;
  // Upstream (2026-12-15): Bot API first for a cached <=20MiB
  // book (no proxy at all), proxy fallback with Range forwarded
  // (the proxy answers 206 now) — shared with /api/bot-dl so
  // KOReader and the browser degrade identically. A Range
  // request is served as-is and skips compression (a partial
  // body cannot be compressed); compression needs the whole
  // file, so it fetches without Range. Proxy dead / 5xx /
  // unconfigured with no Bot API path -> explicit degraded 503
  // text instead of the old opaque proxy_fetch_failed. Still
  // ONE plain GET answering with bytes — no redirect for
  // KOReader to follow.
  const range = request.headers.get("range");
  const wantCompressEarly = !range && typeof dpiChoice === "number"
    && (fmt === "pdf" || fmt === "epub")
    && converterConfigured(env);
  const upstream = await fetchBookUpstream(env, {
    handle, postId, fmt, signingKey,
    range: wantCompressEarly ? null : range,
  });
  if (!upstream.ok) {
    await releaseSlot();
    if (upstream.degraded) return degradedResponse();
    if (upstream.status === 404) return text(404, "not_found");
    return text(429, "too_many_requests");
  }
  const res = upstream.res;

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
  // accept-ranges: bytes + content-range/content-length pass
  // through from whichever upstream served (Bot API or proxy).
  const outHeaders = bookStreamHeaders(
    fmt, downloadFilename(row.title, bookId, fmt, row.author), res, upstream.via);
  const len = res.headers && res.headers.get ? res.headers.get("content-length") : null;
  // No compression asked (or not compressible / not configured /
  // a Range request): stream the bytes exactly as upstream sent
  // them (200 or 206) — no buffering.
  const wantCompress = wantCompressEarly && res.status === 200;
  if (!wantCompress) {
    // Content gate (2026-12-23 audit): a full-body (200) answer
    // is peek-validated before streaming — an HTML error page
    // from the upstream is an honest 502, never a corrupt book
    // file. A 206 Range answer starting mid-file cannot be
    // head-validated and streams as-is (the client holds the
    // head from its first request).
    if (res.status === 200) {
      const peeked = await peekValidatedStream(
        res, fmt, res.headers && res.headers.get ? res.headers.get("content-type") : null);
      if (!peeked.ok) {
        await releaseSlot();
        return text(502, "المصدر لم يعطنا ملف كتاب صالحاً — جرّب لاحقاً أو اختر نسخة أخرى.");
      }
      if (peeked.length !== null) outHeaders["content-length"] = String(peeked.length);
      return new Response(withSlot(peeked.body), { status: 200, headers: outHeaders });
    }
    return new Response(withSlot(res.body), { status: res.status, headers: outHeaders });
  }
  // Compression asked: the original must be buffered to compress
  // it, so a declared size over the converter max serves the
  // original stream untouched (no buffer, no failed attempt).
  const declared = Number(len);
  if (Number.isFinite(declared) && declared > COMPRESS_MAX_INPUT_BYTES) {
    const peeked = await peekValidatedStream(
      res, fmt, res.headers && res.headers.get ? res.headers.get("content-type") : null);
    if (!peeked.ok) {
      await releaseSlot();
      return text(502, "المصدر لم يعطنا ملف كتاب صالحاً — جرّب لاحقاً أو اختر نسخة أخرى.");
    }
    if (peeked.length !== null) outHeaders["content-length"] = String(peeked.length);
    return new Response(withSlot(peeked.body), { status: 200, headers: outHeaders });
  }
  let bytes;
  try {
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch (e) {
    console.warn("[opds-dl] upstream read failed:", e && e.message);
    await releaseSlot();
    return degradedResponse();
  }
  // Soft-fail to the original bytes on EVERY compression-side
  // problem: oversized, bad magic, converter down / error / empty.
  // The user still gets the book, at its original size.
  const serveOriginal = () => {
    releaseSlot();
    outHeaders["content-length"] = String(bytes.length);
    return new Response(bytes, { status: 200, headers: outHeaders });
  };
  // Bad magic is NOT a compression-side problem: the upstream
  // gave us a web page, not the book — honest 502, never the
  // corrupt bytes (2026-12-23 audit).
  if (!magicBytesOk(bytes, fmt)) {
    await releaseSlot();
    return text(502, "المصدر لم يعطنا ملف كتاب صالحاً — جرّب لاحقاً أو اختر نسخة أخرى.");
  }
  if (bytes.length > COMPRESS_MAX_INPUT_BYTES) return serveOriginal();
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