// Cloudflare Pages Function: owner-only private-book download
// (2026-12-15). Route: GET /api/private-dl?t=<priv-dl token>[&dpi=]
//
// The OPDS private feed (functions/opds/[[fp]].js) mints this link
// instead of the old leaking forms (proxy URL with h=<channel> in
// clear text; permanent Drive uc URL). The token payload carries
// only {exp,f,k:"priv-dl",r,u}: r is an HMAC ref of the book
// identity bound to the owner id u — no handle, no Drive id.
//
// Gates, in order, all fail-closed:
//   bad token shape/signature/expired -> 403
//   signing key unset                 -> 503
//   book no longer in the owner's private set (KV priv:<u> or the
//     owner's private/pending_public Drive libraries in D1) -> 404
//     (a forwarded token for a removed book downloads nothing;
//     another user's book can never match: the ref is bound to u
//     and the lookup only reads u's own set)
//   flagged/hidden (re-checked here, not only at mint) -> 403
//   proxy unconfigured (TG books)     -> 503
// Bytes are STREAMED (no 302 — KOReader OPDS 302-following is
// untested, same rule as /api/opds-dl). ?dpi=150|100|72 compresses
// PDF/EPUB <=10MiB via the converter, soft-failing to the original
// on any failure (same rule as opds-dl).

import {
  isFlaggedBook,
  isFlaggedDriveBook,
  isHiddenBook,
  makeToken,
} from "./dl-token.js";
import {
  mimeForPrivateFormat,
  privateBookIdentity,
  privateBookRef,
  verifyPrivateDlToken,
} from "./private-books.js";
import {
  compressBookBytes,
  converterConfigured,
  magicBytesOk,
  parseDpiParam,
  peekValidatedStream,
} from "./send-to-kindle.js";

export const COMPRESS_MAX_INPUT_BYTES = 10 * 1024 * 1024;
const DRIVE_SCAN_LIMIT = 5000;

function text(status, body) {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

function driveFileId(url) {
  const m = /[?&]id=([A-Za-z0-9_-]{10,80})/.exec(String(url || ""));
  return m ? m[1] : null;
}

/** The owner's current private books: KV priv:<u> + D1 private
 *  Drive libraries. Any failure -> [] (fail closed). */
export async function ownerPrivateBooks(env, tgId) {
  const out = [];
  try {
    const kv = env && env.RLIBOOK_KV;
    if (kv) {
      const priv = await kv.get("priv:" + tgId, "json");
      if (Array.isArray(priv)) out.push(...priv.filter(Boolean));
    }
  } catch { /* fail closed below via empty match */ }
  try {
    const db = env && env.TG_D1;
    if (db) {
      const libs = await db
        .prepare(
          "SELECT folder_id FROM drive_libraries" +
            " WHERE submitter_tg_id = ? AND visibility IN ('private', 'pending_public')",
        )
        .bind(tgId)
        .all();
      for (const lib of (libs && libs.results) || []) {
        const folderId = String(lib.folder_id || "");
        if (!/^[A-Za-z0-9_-]{10,64}$/.test(folderId)) continue;
        const res = await db
          .prepare(
            "SELECT title, author, ext, url FROM books" +
              " WHERE source = ? AND kind = 'drive' ORDER BY id LIMIT ?",
          )
          .bind("drive:" + folderId, DRIVE_SCAN_LIMIT)
          .all();
        for (const b of (res && res.results) || []) {
          out.push({
            title: b.title, author: b.author,
            drive_id: driveFileId(b.url), format: b.ext || null,
          });
        }
      }
    }
  } catch { /* fail closed */ }
  return out;
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "GET") return text(405, "method_not_allowed");
  const url = new URL(request.url);
  const token = url.searchParams.get("t") || "";
  const dpiChoice = parseDpiParam(url.searchParams.get("dpi"));
  if (!token) return text(400, "bad_params");
  const signingKey = (env.PROXY_SIGNING_KEY || "").trim();
  if (!signingKey) return text(503, "not_configured");
  const payload = await verifyPrivateDlToken(signingKey, token);
  if (!payload) return text(403, "bad_token");

  // Ownership re-check: resolve the ref against the owner's OWN
  // current private set only.
  const books = await ownerPrivateBooks(env, payload.u);
  let book = null;
  let identity = null;
  for (const b of books) {
    const id = privateBookIdentity(b);
    if (!id) continue;
    if ((await privateBookRef(signingKey, payload.u, id)) === payload.r) {
      book = b; identity = id; break;
    }
  }
  if (!book) return text(404, "not_found");
  const fmt = identity.split(":").pop();
  if (fmt !== payload.f) return text(404, "not_found");

  let upstream;
  if (identity.startsWith("drive:")) {
    const driveId = identity.split(":")[1];
    if (await isFlaggedDriveBook(env, driveId)) return text(403, "unavailable");
    upstream = "https://drive.google.com/uc?id=" + driveId + "&export=download";
  } else {
    const [, handle, post] = identity.split(":");
    const postId = Number(post);
    if (await isFlaggedBook(env, handle, postId)) return text(403, "unavailable");
    if (await isHiddenBook(env, handle, postId)) return text(403, "unavailable");
    const base = (env.PROXY_BASE_URL || "").trim().replace(/\/+$/, "");
    if (!base) return text(503, "proxy_not_configured");
    let ttl = Number(env.PROXY_TOKEN_TTL_SECONDS || 600);
    if (!Number.isFinite(ttl)) ttl = 600;
    ttl = Math.max(60, Math.min(3600, Math.floor(ttl)));
    const proxyToken = await makeToken(
      signingKey, handle, postId, fmt, ttl, Math.floor(Date.now() / 1000));
    upstream = `${base}/dl?h=${encodeURIComponent(handle)}&p=${postId}` +
      `&f=${encodeURIComponent(fmt)}&t=${encodeURIComponent(proxyToken)}`;
  }

  let res;
  try {
    res = await fetch(upstream);
  } catch (e) {
    console.warn("[private-dl] upstream fetch failed:", e && e.message);
    return text(502, "fetch_failed");
  }
  if (!res.ok) {
    if (res.status === 404) return text(404, "not_found");
    if (res.status === 429) return text(429, "too_many_requests");
    return text(502, "fetch_failed");
  }
  const slug = String(book.title || "book").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "book";
  const headers = {
    "content-type": mimeForPrivateFormat(fmt),
    "content-disposition": `attachment; filename="[RliBook] ${slug}.${fmt}"`,
    "cache-control": "no-store",
  };
  const len = res.headers && res.headers.get ? res.headers.get("content-length") : null;
  const wantCompress = typeof dpiChoice === "number"
    && (fmt === "pdf" || fmt === "epub") && converterConfigured(env);
  // Content gate (2026-12-23 audit): peek-validate before
  // streaming — an HTML warning/error page (Drive/proxy) is an
  // honest 502, never a corrupt book file.
  const streamValidated = async () => {
    const peeked = await peekValidatedStream(
      res, fmt, res.headers && res.headers.get ? res.headers.get("content-type") : null);
    if (!peeked.ok) {
      return text(502, "المصدر لم يعطنا ملف كتاب صالحاً — جرّب لاحقاً أو اختر نسخة أخرى.");
    }
    if (peeked.length !== null) headers["content-length"] = String(peeked.length);
    else if (len) headers["content-length"] = len;
    return new Response(peeked.body, { status: 200, headers });
  };
  if (!wantCompress) return streamValidated();
  const declared = Number(len);
  if (Number.isFinite(declared) && declared > COMPRESS_MAX_INPUT_BYTES) {
    return streamValidated();
  }
  let bytes;
  try {
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch {
    return text(502, "fetch_failed");
  }
  const serveOriginal = () => {
    headers["content-length"] = String(bytes.length);
    return new Response(bytes, { status: 200, headers });
  };
  if (!magicBytesOk(bytes, fmt)) {
    return text(502, "المصدر لم يعطنا ملف كتاب صالحاً — جرّب لاحقاً أو اختر نسخة أخرى.");
  }
  if (bytes.length > COMPRESS_MAX_INPUT_BYTES) return serveOriginal();
  const compressed = await compressBookBytes(env, bytes, mimeForPrivateFormat(fmt), dpiChoice);
  if (!compressed) return serveOriginal();
  headers["content-length"] = String(compressed.length);
  return new Response(compressed, { status: 200, headers });
}
