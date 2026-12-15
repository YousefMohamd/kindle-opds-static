// Shared private-books helpers (RliBook, 2026-12-01 — email sync).
//
// The neglected path: a user emails a catalog book to their Kindle
// (website /api/send-to-kindle, or the bot's "Send to email") and the
// book never lands in priv:<tg_id> — so it never shows in "My Private
// Books" (KOReader OPDS private feed, /kindle/private, catalog file
// menu). Owned/paid uploads already record there; emailed books now
// record the same way, in the same shape the bot writes
// (src/emailed-book.ts — same field names, same key scheme):
//   title / author / source / added_at (+ kind / ext / size / url /
//   file_name) and the download identity: tg_handle / tg_post /
//   format (Telegram — proxy mint), lib / id (OPDS — Hindawi / DOAB
//   direct URL), drive_id (Drive — uc download URL).
//
// Download links (privateDownloadUrl): minted at feed-render time
// with the EXISTING token issuer (functions/api/dl-token.js — the
// ~/workspace/rlibook-token-issuer design, already live in this
// repo with OPDS + short-link support). The token is HMAC-signed,
// single-book, short-lived (PROXY_TOKEN_TTL_SECONDS, default 600,
// clamped 60..3600); the proxy verifies signature + expiry + exact
// (h, p, f), so no KV mint record is needed — "mint in KV" would
// buy a lookup with no security benefit (nothing to revoke in a
// 10-minute single-book token). The flag/hide gates run BEFORE
// minting and fail closed (a KV error means no link, like the
// issuer itself). Mint caps are deliberately NOT applied here:
// the feed is already authenticated by the 22-char fingerprint
// (a per-user bearer), the token is single-book + short-lived, and
// the proxy enforces its own per-IP rate limit (30/min) — the
// 5/day mint caps belong to the anonymous public download button,
// not to a fingerprinted private feed. If the proxy is not
// configured (PROXY_BASE_URL / PROXY_SIGNING_KEY unset) no link is
// emitted — the metadata still shows, exactly as before.
//
// No secrets here, no network except the KV reads the gates need.

import {
  isFlaggedBook,
  isFlaggedDriveBook,
  isHiddenBook,
  makeToken,
  resolveOpdsAcquisitionUrl,
} from "./dl-token.js";

const DEFAULT_TTL_SECONDS = 600;

const MIME_BY_FORMAT = {
  epub: "application/epub+zip",
  pdf: "application/pdf",
  mobi: "application/x-mobipocket-ebook",
  azw3: "application/vnd.amazon.ebook",
  txt: "text/plain",
  kfx: "application/octet-stream",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

export function mimeForPrivateFormat(fmt) {
  if (!fmt) return "application/epub+zip";
  return MIME_BY_FORMAT[String(fmt).toLowerCase()] || "application/octet-stream";
}

function slugForKey(value) {
  return (
    String(value || "")
      .toLowerCase()
      .replace(/[^a-z0-9\u0600-\u06ff]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "book"
  );
}

/** Stable dedupe identity for one emailed book, same scheme as the
 *  bot (src/emailed-book.ts): tg:<handle>:<post>:<fmt>,
 *  drive:<fileId>:<fmt>, opds:<lib>:<id>:<fmt>, or a title-based
 *  fallback when the book carries no download identity. Exported
 *  for tests. */
export function privateBookKey(opts = {}) {
  const fmt = String(opts.format || opts.ext || "epub").trim().toLowerCase() || "epub";
  const tgPost = opts.tgPost ?? opts.tgPostId;
  if (opts.tgHandle && tgPost) {
    return `tg:${opts.tgHandle}:${tgPost}:${fmt}`;
  }
  if (opts.driveId) return `drive:${opts.driveId}:${fmt}`;
  if (opts.lib && opts.id) {
    const idPart =
      String(opts.lib) === "doab" ? slugForKey(opts.id) : String(opts.id);
    return `opds:${opts.lib}:${idPart}:${fmt}`;
  }
  return `title:${slugForKey(opts.source || "")}:${slugForKey(opts.title || "")}:${fmt}`;
}

/** Build one priv:<tg_id> record for an emailed book. Pure —
 *  no I/O. `added_at` is stamped here (ISO). The caller supplies
 *  the download identity it knows (tgHandle/tgPost/format, lib/id,
 *  driveId); fields it does not know are simply absent, and the
 *  book is then metadata-only (no download link in the feed). */
export function buildPrivateBookRecord(opts = {}) {
  // Accept tgPostId as well as tgPost (send-to-kindle passes the
  // former, the bot-shaped record uses the latter).
  const tgPost = opts.tgPost ?? opts.tgPostId;
  const fmt = String(opts.format || opts.ext || "epub").trim().toLowerCase() || "epub";
  const rec = {
    title: opts.title || "Book",
    author: opts.author ?? null,
    source: opts.source || "—",
    added_at: new Date().toISOString(),
    kind: opts.kind || (opts.tgHandle ? "tg" : "opds"),
    ext: fmt,
    key: privateBookKey({ ...opts, tgPost, format: fmt }),
  };
  if (opts.size) rec.size = opts.size;
  if (opts.url) rec.url = opts.url;
  if (opts.fileName) rec.file_name = opts.fileName;
  if (opts.tgHandle) rec.tg_handle = opts.tgHandle;
  if (tgPost != null) rec.tg_post = String(tgPost);
  if (opts.tgHandle || opts.format) rec.format = fmt;
  if (opts.lib) rec.lib = opts.lib;
  if (opts.id != null) rec.id = String(opts.id);
  if (opts.driveId) rec.drive_id = opts.driveId;
  return rec;
}

function sameBook(a, b) {
  if (a && b && a.key && b.key) return a.key === b.key;
  return (
    (a.title || "") === (b.title || "") &&
    (a.author || null) === (b.author || null) &&
    (a.source || "") === (b.source || "")
  );
}

/** Idempotent append to priv:<tg_id> (same rule as the bot's
 *  Store.addPrivateBookIfAbsent): skip when a record with the same
 *  key — or, for legacy records without one, the same
 *  title+author+source — is already there. Best-effort: returns
 *  true when added, false when already there OR the write failed.
 *  NEVER throws, so a KV failure can never fail the email that
 *  already went out. */
export async function recordPrivateBook(kv, tgId, record) {
  if (!kv || !tgId || !record) return false;
  try {
    const raw = await kv.get("priv:" + tgId);
    let list = [];
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) list = parsed;
      } catch {
        list = [];
      }
    }
    if (list.some((b) => sameBook(b, record))) return false;
    list.push(record);
    await kv.put("priv:" + tgId, JSON.stringify(list));
    return true;
  } catch (e) {
    console.warn("[private-books] priv record failed (email already sent):", e && e.message);
    return false;
  }
}

function clampTtl(env) {
  let ttl = Number((env && env.PROXY_TOKEN_TTL_SECONDS) || DEFAULT_TTL_SECONDS);
  if (!Number.isFinite(ttl)) ttl = DEFAULT_TTL_SECONDS;
  return Math.max(60, Math.min(3600, Math.floor(ttl)));
}

// --- Flexible compression, OPDS side (2026-12-01, Item 1) ---------
// The DPI question for direct download + KOReader OPDS. THE RULE IS
// IDENTICAL to the bot's shouldAskCompression (src/convert.ts) and
// the email path's inline condition (functions/api/send-to-kindle.js
// — ask AFTER the bytes are fetched there, because only then is the
// size known): ask ONLY for PDF/EPUB, ONLY when the file is over
// 1 MB or its size is unknown, ONLY when the converter is
// configured (CONVERTER_URL + CONVERTER_SECRET as Pages env vars).
// A failed /compress always falls back to the original bytes —
// compression never breaks delivery. The three implementations MUST
// stay identical; this local twin exists because importing
// send-to-kindle.js here would be a cycle (it imports this file).
export const COMPRESSION_MIN_BYTES = 1024 * 1024; // 1 MB
export const COMPRESSIBLE_FORMATS = new Set(["pdf", "epub"]);
export const COMPRESS_DPI_CHOICES = [150, 100, 72];

/** True when the converter is configured in env (same shape as the
 *  bot's converterConfig). Exported for tests. */
export function converterConfigured(env) {
  return !!(
    env && (env.CONVERTER_URL || "").trim() &&
    (env.CONVERTER_SECRET || "").trim()
  );
}

const SIZE_TEXT_RE = /^(\d+(?:[.,]\d+)?)\s*(B|KB|MB|GB)$/i;
const SIZE_MULT = { B: 1, KB: 1024, MB: 1024 * 1024, GB: 1024 * 1024 * 1024 };

/** A recorded size -> bytes, or null when unknown/invalid. Accepts
 *  a byte count (number, as buildPrivateBookRecord stores it) or
 *  the indexer's size text ("2.7 MB", "888.9 KB" — the same shape
 *  tg-search.js validateSize accepts). Never invents: null means
 *  "unknown", and the ask rule treats unknown as "ask". Exported
 *  for tests. */
export function parseSizeBytes(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
  }
  if (typeof value === "string") {
    const m = SIZE_TEXT_RE.exec(value.trim());
    if (!m) return null;
    const n = Number(m[1].replace(",", "."));
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.floor(n * SIZE_MULT[m[2].toUpperCase()]);
  }
  return null;
}

/** True when the caller should offer a DPI choice before delivering
 *  this book: a compressible format, a converter that is actually
 *  configured, and a file big enough for the saving to matter —
 *  over 1 MB, or an unknown size (null: ask rather than silently
 *  send a possibly-large file uncompressed). A known size at or
 *  under 1 MB is sent as-is, no question. Pure, for tests. */
export function shouldAskCompression(fmt, sizeBytes, configured) {
  if (!configured) return false;
  if (!COMPRESSIBLE_FORMATS.has(String(fmt || "").trim().toLowerCase())) return false;
  if (sizeBytes === null || sizeBytes === undefined) return true;
  if (!Number.isFinite(sizeBytes) || sizeBytes < 0) return true;
  return sizeBytes > COMPRESSION_MIN_BYTES;
}

/** The handle-free compressed-download URL for one Telegram book:
 *  <origin>/api/dl-compressed?b=<v1 token>&dpi=<dpi|orig>. The
 *  token is the SAME v1 proxy token privateDownloadUrl mints
 *  (single-book, 10-minute, HMAC-signed) — opaque base64url in the
 *  URL, so no channel handle ever appears in a feed link (the
 *  Telegram OPDS feed forbids channel names in any link). The
 *  route verifies the token, fetches the original from the proxy,
 *  compresses (or 302s straight to the proxy URL for dpi=orig),
 *  and soft-fails to the original on any /compress failure.
 *  Returns null when the proxy is unconfigured or the identity is
 *  bad. Exported for tests. */
export async function compressedBlobUrl(env, origin, handle, postId, fmt, dpi) {
  const h = String(handle || "").trim().replace(/^@+/, "").toLowerCase();
  const p = Number(postId);
  const f = String(fmt || "").trim().toLowerCase();
  const d = dpi === "orig" ? "orig" : Number(dpi);
  if (!/^[a-z0-9_-]{3,64}$/.test(h)) return null;
  if (!Number.isSafeInteger(p) || p < 1) return null;
  if (!COMPRESSIBLE_FORMATS.has(f) && d !== "orig") return null;
  if (d !== "orig" && !COMPRESS_DPI_CHOICES.includes(d)) return null;
  const base = (env && env.PROXY_BASE_URL ? String(env.PROXY_BASE_URL) : "").trim().replace(/\/+$/, "");
  const signingKey = (env && env.PROXY_SIGNING_KEY ? String(env.PROXY_SIGNING_KEY) : "").trim();
  if (!base || !signingKey) return null;
  const o = String(origin || "").trim().replace(/\/+$/, "");
  if (!o) return null;
  const ttl = clampTtl(env);
  const now = Math.floor(Date.now() / 1000);
  const token = await makeToken(signingKey, h, p, f, ttl, now);
  return `${o}/api/dl-compressed?b=${encodeURIComponent(token)}&dpi=${d}`;
}

/** Link titles for the DPI choice (Arabic-first, same wording as
 *  the bot's cmp_* labels and the email choice page). Exported for
 *  tests. */
export function compressionLinkTitle(dpi) {
  if (dpi === "orig") return "الملف الأصلي (بدون ضغط)";
  if (dpi === 150) return "150 DPI ✅ موصى به";
  if (dpi === 100) return "100 DPI";
  if (dpi === 72) return "72 DPI";
  return "";
}

/** The acquisition links for one private book: [original] normally,
 *  [original + 150 + 100 + 72] when the compression rule matches —
 *  each with a distinct title so KOReader presents them as
 *  choices. Only Telegram books get DPI variants (Drive / OPDS
 *  books have no signed-token route to compress through); they
 *  keep their single original link. The variants ride the
 *  handle-free blob route /api/dl-compressed?b=<v1 token>&dpi=…
 *  (the same single-book, 10-minute token the original link
 *  already mints — opaque base64url, no channel handle in the
 *  URL). The Telegram OPDS feed does NOT use this helper: its
 *  links ride KOReader fix A (/api/opds-dl, D1-resolved,
 *  verified-fingerprint-only). `origin` is the site origin for
 *  the absolute blob URLs. Returns [] when no link can be minted
 *  (flagged/hidden, proxy unconfigured) — the caller then shows
 *  metadata only, exactly as before. Exported for the feed +
 *  tests. */
export async function privateDownloadUrls(env, fp, book, origin, tgId) {
  if (!book) return [];
  const fmt = String(book.format || book.ext || "epub").trim().toLowerCase() || "epub";
  const orig = await privateDownloadUrl(env, fp, book, origin, tgId);
  if (!orig) return [];
  const isTg = Boolean(book.tg_handle && book.tg_post);
  if (!isTg) return [orig];
  const handle = String(book.tg_handle).trim().replace(/^@+/, "").toLowerCase();
  const postId = Number(book.tg_post);
  if (!/^[a-z0-9_-]{3,64}$/.test(handle) || !Number.isSafeInteger(postId) || postId < 1) return [orig];
  const sizeBytes = parseSizeBytes(book.size);
  if (!shouldAskCompression(fmt, sizeBytes, converterConfigured(env))) {
    return [orig];
  }
  const type = mimeForPrivateFormat(fmt);
  const links = [{ ...orig, title: compressionLinkTitle("orig") }];
  // DPI variants ride the same owner token (2026-12-15): the old
  // dl-compressed blob token's payload carried h/p base64-readable.
  for (const dpi of COMPRESS_DPI_CHOICES) {
    links.push({ href: orig.href + "&dpi=" + dpi, type, title: compressionLinkTitle(dpi) });
  }
  return links;
}


// --- Owner-only OPDS download token (2026-12-15) -------------------
// The private feed used to emit (a) a signed proxy URL with the
// channel handle in clear text (h=<handle>&p=<post>) and (b) a
// permanent Drive uc URL. Both leak: the handle breaks source
// hiding, and the Drive link never expires. Now TG/Drive private
// books link to /api/private-dl?t=<token>: payload carries ONLY
// {exp,f,k:"priv-dl",r,u} where r is an HMAC ref of the book
// identity bound to the owner id — no handle, no Drive id, not
// even base64-readable. The endpoint re-verifies ownership at
// download time (book still in priv:<u> or the owner's private
// Drive libraries), so a forwarded/expired token or a book removed
// from the private library downloads nothing. TTL = the existing
// 600s clamp. Fail closed: no signing key / no owner / no origin
// -> no link (metadata only), never the old leaking URL.
function b64url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(str) {
  const clean = String(str).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(clean + "=".repeat((4 - (clean.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function hmacB64(signingKey, text) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(signingKey),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return b64url(new Uint8Array(sig));
}

/** Canonical private-book identity, or null (public OPDS books
 *  keep their public link and need no owner token). */
export function privateBookIdentity(book) {
  if (!book) return null;
  const fmt = String(book.format || book.ext || "epub").trim().toLowerCase() || "epub";
  const driveId = book.drive_id || (book.lib && book.id && /^(khazendar|sahwa|electronic|drive)$/.test(book.lib) ? book.id : null);
  if (driveId) return `drive:${driveId}:${fmt}`;
  if (book.tg_handle && book.tg_post) {
    const handle = String(book.tg_handle).trim().replace(/^@+/, "").toLowerCase();
    const postId = Number(book.tg_post);
    if (/^[a-z0-9_]{3,64}$/.test(handle) && Number.isSafeInteger(postId) && postId >= 1) {
      return `tg:${handle}:${postId}:${fmt}`;
    }
  }
  return null;
}

/** Opaque owner-bound ref for one identity (22 chars). */
export async function privateBookRef(signingKey, tgId, identity) {
  return (await hmacB64(signingKey, `priv-ref:${tgId}:${identity}`)).slice(0, 22);
}

/** Mint the owner-only download token, or null when unconfigured. */
export async function makePrivateDlToken(env, tgId, book,
  nowSeconds = Math.floor(Date.now() / 1000)) {
  const signingKey = (env && env.PROXY_SIGNING_KEY ? String(env.PROXY_SIGNING_KEY) : "").trim();
  const identity = privateBookIdentity(book);
  const uid = Number(tgId);
  if (!signingKey || !identity || !Number.isSafeInteger(uid) || uid < 1) return null;
  const fmt = identity.split(":").pop();
  const ref = await privateBookRef(signingKey, uid, identity);
  const exp = nowSeconds + clampTtl(env);
  const payload = `{"exp":${exp},"f":${JSON.stringify(fmt)},"k":"priv-dl","r":${JSON.stringify(ref)},"u":${uid}}`;
  const payloadB64 = b64url(new TextEncoder().encode(payload));
  return `v1.${payloadB64}.${await hmacB64(signingKey, payloadB64)}`;
}

/** Verify a private-dl token -> {u, r, f, exp} or null. Signature
 *  first, then purpose + expiry. Never throws. */
export async function verifyPrivateDlToken(signingKey, token,
  nowSeconds = Math.floor(Date.now() / 1000)) {
  try {
    if (!signingKey || typeof token !== "string") return null;
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== "v1") return null;
    const key = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(signingKey),
      { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("HMAC", key,
      b64urlDecode(parts[2]), new TextEncoder().encode(parts[1]));
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
    if (!payload || payload.k !== "priv-dl") return null;
    if (!Number.isFinite(payload.exp) || payload.exp <= nowSeconds) return null;
    if (!Number.isSafeInteger(payload.u) || payload.u < 1) return null;
    if (typeof payload.r !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(payload.r)) return null;
    if (typeof payload.f !== "string" || !payload.f) return null;
    return payload;
  } catch {
    return null;
  }
}

function hasDownloadIdentity(book) {
  return Boolean(
    (book && book.tg_handle && book.tg_post) || (book && book.drive_id) || (book && book.lib && book.id),
  );
}

/** True when a priv record COULD have a download link (it carries
 *  a download identity) — used by the feed to tell "unavailable
 *  right now" apart from "this book never had a link". Exported
 *  for the feed + tests. */
export function privateBookHasDownloadIdentity(book) {
  return hasDownloadIdentity(book);
}

/** The acquisition link for one private book, or null. Drive books
 *  link straight to the uc URL (unchanged behaviour — the flag
 *  gate still applies, fail closed). Telegram books get a
 *  short-lived signed proxy URL (flag/hide gates first, fail
 *  closed; proxy unconfigured -> null). OPDS books (Hindawi/DOAB)
 *  link to their public acquisition URL. `fp` is the viewer's
 *  fingerprint (unused today beyond the caller's verification —
 *  the feed only calls this for a verified fp; kept in the
 *  signature so a future per-user mint cap can use it without
 *  another call-site change). */
export async function privateDownloadUrl(env, fp, book, origin, tgId) {
  if (!book) return null;
  const fmt = String(book.format || book.ext || "epub").trim().toLowerCase() || "epub";
  const identity = privateBookIdentity(book);
  if (identity) {
    // Flag/hide gates first, fail closed (unchanged).
    if (identity.startsWith("drive:")) {
      if (await isFlaggedDriveBook(env, identity.split(":")[1])) return null;
    } else {
      const [, handle, post] = identity.split(":");
      if (await isFlaggedBook(env, handle, Number(post))) return null;
      if (await isHiddenBook(env, handle, Number(post))) return null;
    }
    const o = String(origin || "").trim().replace(/\/+$/, "");
    if (!o || !tgId) return null; // fail closed: never leak h=/drive id
    const token = await makePrivateDlToken(env, tgId, book);
    if (!token) return null;
    return {
      href: `${o}/api/private-dl?t=${encodeURIComponent(token)}`,
      type: book.m || mimeForPrivateFormat(fmt),
    };
  }
  // OPDS books (Hindawi / DOAB): the public acquisition URL.
  if (book.lib && book.id) {
    const href = resolveOpdsAcquisitionUrl(book.lib, book.id);
    if (!href) return null;
    return { href, type: mimeForPrivateFormat(fmt) };
  }
  return null;
}
