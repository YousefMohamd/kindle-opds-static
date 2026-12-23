// Cloudflare Pages Function: compressed direct download (RliBook,
// Item 1, 2026-12-01).
// Route: GET /api/dl-compressed?c=<16-char short code>
//        GET /api/dl-compressed?b=<v1 proxy token>&dpi=<150|100|72|orig>
//
//   GET /api/dl-compressed?c=Ab3dEf9hJk2mNn4p
//     -> 200, the COMPRESSED book bytes (Content-Type = the book
//        MIME, Content-Disposition attachment), or a 302 to the
//        original target on ANY compression-side failure.
//   GET /api/dl-compressed?b=v1....&dpi=150
//     -> same, for the OPDS / no-KV signed-blob path (the token is
//        the opaque v1 proxy token — no channel handle in the URL).
//   GET /api/dl-compressed?b=v1....&dpi=orig
//     -> 302 straight to the signed proxy URL (no fetch, no work).
//
// WHY THIS EXISTS: direct download (/kindle/get -> /k/<code> -> the
// proxy) and KOReader OPDS acquisition stream bytes with no place
// to ask the DPI question. The question is now asked BEFORE the
// short link is shown (/kindle/get) or in the feed (OPDS), and the
// choice rides here: a one-time KV code (the /k/ entry, consumed
// on serve so single-use still holds) or a signed 10-minute token
// (the private feed's blob links, and /kindle/get's no-KV
// fallback). KOReader's Telegram feed does NOT use this route:
// its links ride /api/opds-dl (fix A, D1-resolved,
// verified-fingerprint-only) with ?dpi= honoured there.
//
// SOFT-FAIL, ALWAYS: converter unconfigured, fetch failure,
// non-2xx origin, oversized (>10 MB, the converter max), bad
// magic bytes, /compress non-200 / X-Compress-Error / empty —
// every one of these 302s to the ORIGINAL target URL (for ?c=)
// or the signed proxy URL (for ?b=). The user still gets the
// book, at its original size. Only an unknown/expired code or a
// bad/expired token 404s (uniform page, never the reason).
// The ?c= path consumes the code BEFORE fetching: a failed
// compression attempt still delivers the book via the 302, and
// the link stays single-use. The ?b= token is replayable within
// its 10-minute life, like the raw proxy URL it wraps — same
// honesty caveat as the private feed's signed links today.
// Hidden books: the hidden gate ran at mint/feed-render time
// (mintTokenForBook / privateDownloadUrl); this route does not
// re-check, exactly like the /k/ resolver today — the 10-minute
// token life bounds it.
//
// Env (same values as the token issuer + converter):
//   PROXY_SIGNING_KEY (required for ?b=) — same value as the proxy's.
//   PROXY_BASE_URL    (required for ?b=) — e.g. https://<proxy>/.
//   CONVERTER_URL + CONVERTER_SECRET (optional — unset -> every
//     request serves/redirects to the original, never an error).

import {
  resolveAndConsumeShortLink,
  resolveShortLink,
  verifyDownloadToken,
} from "./dl-token.js";
import {
  compressBookBytes,
  converterConfigured,
  magicBytesOk,
  parseDpiParam,
} from "./send-to-kindle.js";
import { mimeForPrivateFormat } from "./private-books.js";

// Converter max input (same as functions/api/convert-book.js
// CONVERT_MAX_INPUT_BYTES): a larger original 302s to itself,
// never compressed — the converter would refuse it anyway.
export const COMPRESS_MAX_INPUT_BYTES = 10 * 1024 * 1024;

function notFoundPage() {
  const body = "<!DOCTYPE html>\n<html lang=\"ar\" dir=\"rtl\">\n<head>\n"
    + "<meta charset=\"utf-8\">\n"
    + "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n"
    + "<title>انتهى الرابط — RliBook</title>\n"
    + "<style>body{font-family:system-ui,Tahoma,sans-serif;max-width:760px;"
    + "margin:0 auto;padding:1rem;line-height:1.7;color:#1c1c1c;background:#fdfdf8}"
    + "a{color:#0b5cad}</style>\n</head>\n<body>\n"
    + "<h1>RliBook</h1>\n"
    + "<p>هذا الرابط يعمل مرة واحدة فقط، خلال 10 دقائق، ولكتاب واحد — إن استُخدم من قبل أو انتهت صلاحيته، عُد إلى صفحة الكتاب واضغط «احصل على الكتاب على جهازك» مجدداً ليصلك رابط جديد.</p>\n"
    + "<p><a href=\"/\">← الرئيسية</a></p>\n</body></html>";
  return new Response(body, {
    status: 404,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

function invalidBookPage() {
  const body = "<!DOCTYPE html>\n<html lang=\"ar\" dir=\"rtl\">\n<head>\n"
    + "<meta charset=\"utf-8\">\n"
    + "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n"
    + "<title>ملف غير صالح — RliBook</title>\n"
    + "<style>body{font-family:system-ui,Tahoma,sans-serif;max-width:760px;"
    + "margin:0 auto;padding:1rem;line-height:1.7;color:#1c1c1c;background:#fdfdf8}"
    + "a{color:#0b5cad}</style>\n</head>\n<body>\n"
    + "<h1>RliBook</h1>\n<p>المصدر لم يعطنا ملف كتاب صالحاً (ردّ بصفحة ويب بدلاً من الملف)، "
    + "فلم نرسل لك ملفاً تالفاً. جرّب لاحقاً أو اختر نسخة أخرى من الكتاب.</p>\n"
    + "<p><a href=\"/\">← الرئيسية</a></p>\n</body></html>";
  return new Response(body, {
    status: 502,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

function redirect(url) {
  return new Response(null, {
    status: 302,
    headers: { location: url, "cache-control": "no-store" },
  });
}

/** Fetch the original bytes and compress them, or return null when
 *  the caller should serve/redirect to the original instead.
 *  Never throws: any fetch problem, oversize, bad magic, or
 *  /compress failure is null. `fetchImpl` is injectable for tests. */
export async function fetchCompressed(env, originUrl, fmt, dpi, fetchImpl = fetch) {
  if (!converterConfigured(env)) return null;
  let res;
  try {
    res = await fetchImpl(originUrl);
  } catch {
    return null;
  }
  if (!res || !res.ok) return null;
  const declared = Number(res.headers && res.headers.get
    ? res.headers.get("content-length") : NaN);
  if (Number.isFinite(declared) && declared > COMPRESS_MAX_INPUT_BYTES) return null;
  let bytes;
  try {
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch {
    return null;
  }
  if (bytes.length === 0 || bytes.length > COMPRESS_MAX_INPUT_BYTES) return null;
  // Proven-invalid original (HTML/error page, truncated):
  // distinguished from compression-side failures so the caller
  // answers honestly instead of redirecting to the corrupt
  // file (2026-12-23 audit).
  if (!magicBytesOk(bytes, fmt)) return { invalid: true };
  const compressed = await compressBookBytes(
    env, bytes, mimeForPrivateFormat(fmt), dpi, fetchImpl);
  if (!compressed) return null;
  return { bytes: compressed, originalBytes: bytes.length };
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "GET") {
    return new Response("method_not_allowed", {
      status: 405,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  const url = new URL(request.url);
  const code = (url.searchParams.get("c") || "").trim();
  const blob = (url.searchParams.get("b") || "").trim();

  // ---- one-time short-code path (from /k/<code>) -----------------
  if (code) {
    if (!/^[A-Za-z0-9]{16}$/.test(code)) return notFoundPage();
    const peek = await resolveShortLink(env, code);
    if (!peek) return notFoundPage();
    // Consume FIRST: single-use holds at the serving point, and a
    // soft-fail 302 still delivers the book on this same tap.
    const entry = await resolveAndConsumeShortLink(env, code);
    if (!entry) return notFoundPage();
    const fmt = String(entry.fmt || "").toLowerCase();
    const dpi = entry.dpi;
    const isCompressible = (fmt === "pdf" || fmt === "epub")
      && (dpi === 150 || dpi === 100 || dpi === 72);
    if (!isCompressible) return redirect(entry.url);
    const filename = entry.fn || ("book." + fmt);
    const out = await fetchCompressed(env, entry.url, fmt, dpi);
    if (out && out.invalid) return invalidBookPage();
    if (!out) return redirect(entry.url);
    const savedPct = out.originalBytes
      ? ((100 * (out.originalBytes - out.bytes.length)) / out.originalBytes).toFixed(1)
      : "0.0";
    return new Response(out.bytes, {
      status: 200,
      headers: {
        "content-type": mimeForPrivateFormat(fmt),
        "content-disposition": 'attachment; filename="book.' + fmt
          + '"; filename*=UTF-8\'\'' + encodeURIComponent(filename),
        "content-length": String(out.bytes.length),
        "X-Compress-Saved-Pct": savedPct,
        "cache-control": "no-store",
      },
    });
  }

  // ---- signed-blob path (private feed / no-KV /kindle/get) --------
  if (blob) {
    const dpiChoice = parseDpiParam(url.searchParams.get("dpi"));
    if (dpiChoice === null) {
      return new Response("bad_params", {
        status: 400,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    }
    const signingKey = (env.PROXY_SIGNING_KEY || "").trim();
    const base = (env.PROXY_BASE_URL || "").trim().replace(/\/+$/, "");
    if (!signingKey || !base) return notFoundPage();
    const id = await verifyDownloadToken(signingKey, blob);
    if (!id) return notFoundPage();
    const proxyUrl = `${base}/dl?h=${encodeURIComponent(id.handle)}&p=${id.postId}`
      + `&f=${encodeURIComponent(id.fmt)}&t=${encodeURIComponent(blob)}`;
    if (dpiChoice === "orig") return redirect(proxyUrl);
    if (id.fmt !== "pdf" && id.fmt !== "epub") return redirect(proxyUrl);
    const out = await fetchCompressed(env, proxyUrl, id.fmt, dpiChoice);
    if (out && out.invalid) return invalidBookPage();
    if (!out) return redirect(proxyUrl);
    const savedPct = out.originalBytes
      ? ((100 * (out.originalBytes - out.bytes.length)) / out.originalBytes).toFixed(1)
      : "0.0";
    return new Response(out.bytes, {
      status: 200,
      headers: {
        "content-type": mimeForPrivateFormat(id.fmt),
        "content-disposition": 'attachment; filename="book.' + id.fmt + '"',
        "content-length": String(out.bytes.length),
        "X-Compress-Saved-Pct": savedPct,
        "cache-control": "no-store",
      },
    });
  }

  return notFoundPage();
}
