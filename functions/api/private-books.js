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
export async function privateDownloadUrl(env, fp, book) {
  if (!book) return null;
  const fmt = String(book.format || book.ext || "epub").trim().toLowerCase() || "epub";

  // Drive books (KV drive_id, or lib/id with a drive kind): the
  // direct uc URL — same link the feed always emitted. A flagged
  // Drive file gets no link (fail closed on a KV error, like the
  // issuer's own gate).
  const driveId = book.drive_id || (book.lib && book.id && /^(khazendar|sahwa|electronic|drive)$/.test(book.lib) ? book.id : null);
  if (driveId) {
    if (await isFlaggedDriveBook(env, driveId)) return null;
    return {
      href: "https://drive.google.com/uc?id=" + driveId + "&export=download",
      type: book.m || mimeForPrivateFormat(fmt),
    };
  }

  // Telegram books: mint a short-lived proxy token (the issuer).
  if (book.tg_handle && book.tg_post) {
    const handle = String(book.tg_handle).trim().replace(/^@+/, "").toLowerCase();
    const postId = Number(book.tg_post);
    if (!/^[a-z0-9_]{3,64}$/.test(handle) || !Number.isSafeInteger(postId) || postId < 1) return null;
    const base = (env && env.PROXY_BASE_URL ? String(env.PROXY_BASE_URL) : "").trim().replace(/\/+$/, "");
    const signingKey = (env && env.PROXY_SIGNING_KEY ? String(env.PROXY_SIGNING_KEY) : "").trim();
    if (!base || !signingKey) return null;
    if (await isFlaggedBook(env, handle, postId)) return null;
    if (await isHiddenBook(env, handle, postId)) return null;
    const ttl = clampTtl(env);
    const now = Math.floor(Date.now() / 1000);
    const token = await makeToken(signingKey, handle, postId, fmt, ttl, now);
    return {
      href: `${base}/dl?h=${encodeURIComponent(handle)}&p=${postId}&f=${encodeURIComponent(fmt)}&t=${encodeURIComponent(token)}`,
      type: mimeForPrivateFormat(fmt),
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
