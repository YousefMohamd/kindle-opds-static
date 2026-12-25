// Cloudflare Pages Function: Block 2 download-token issuer (RliBook).
// Route: GET /api/dl-token?h=<handle>&p=<post_id>&f=<format>
//        (Telegram books, legacy form — no lib needed)
//        GET /api/dl-token?lib=<slug>&id=<book id>&f=<format>
//        (OPDS books — khazendar / sahwa / electronic / hindawi / doab / drive)
//        GET /api/dl-token?lib=tg&h=<handle>&p=<post_id>&f=<format>
//
//   GET /api/dl-token?h=khazendar&p=12345&f=epub
//     -> 200 { ok: true, token: "v1....", exp: 179..., ttl: 600,
//              url: "https://rlibook.tech/api/bot-dl?t=v1....",
//              proxy_url: "https://<proxy>/dl?...",
//              short: "/k/Ab3dEf9hJk2mNn4p" }
//   GET /api/dl-token?lib=hindawi&id=13028368&f=epub
//     -> 200 { ok: true, token: "v1....", exp: ..., ttl: 600,
//              url: null, short: "/k/..." }
//        (url is null for OPDS books: the Block 2 proxy verifies
//        tokens for Telegram posts only (its verify_token requires a
//        numeric post id), so there is no signed proxy URL for an
//        OPDS book yet. The `short` link IS the OPDS download path:
//        /k/<code> redirects to the book's public acquisition URL
//        (Drive / Hindawi / DOAB — the same public source the OPDS
//        feed already links to). A proxy change to accept lib:id
//        tokens is a separate proxy-repo task, not this file.)
//
// The token is the SAME scheme the download proxy verifies
// (rlibook-download-proxy/app/tokens.py, v1):
//   payload = {"exp":N,"f":"epub","h":"khazendar","p":12345}
//     — JSON, sorted keys, no spaces —
//   token = "v1." + base64url(payload_json)
//                + "." + base64url(HMAC-SHA256(PROXY_SIGNING_KEY, payload_b64))
// The proxy checks shape, signature, exact (h, p, f) match and expiry.
// A token is single-book: it cannot be reused for another channel,
// post or format. For OPDS books p is the book id STRING
// ({"h":"hindawi","p":"13028368"}) — same HMAC, same format; the
// proxy does not accept that form yet (see above).
//
// Flag — read this before wiring the button (flag policy
// 2026-12-01): a flag is a 🚩 badge ONLY. A `flag:<handle>:<post_id>`
// key (or `flag:drive:<fileId>` for Drive-kind OPDS books — the flag
// is on the Drive FILE, not the library that listed it, so one key
// covers the same file under any drive-kind lib) NO LONGER blocks a
// mint: flagged books mint, download, email and read like any other
// book. The keys still exist (the bot's report flow sets them; the
// website reads them for the 🚩 badge via the flags:all blob) and
// isFlaggedBook / isFlaggedDriveBook below still answer them —
// they are just not a delivery gate any more. Hindawi / DOAB
// (PD/CC libraries) are never flagged.
//   * The issuer does NOT prove the book exists, and does NOT prove
//     it is public-domain / CC. Do NOT present it as a completed
//     legal check.
//
// Hidden gate (owner-only /hide, Workstream 2b): a KV key
// `hidden:<handle>:<post_id>` (set by the owner's /hide in the
// bot, or a manual KV put) means the book was REMOVED -> 403
// "hidden", no token. The same gate also refuses every book whose
// source handle is owner-hidden (`hiddenSources: ["handle", ...]`
// in the flags:all blob, written by the bot — see isHiddenBook).
// This is checked BEFORE any counter is taken
// (a refused mint never burns quota). Hidden is NOT flagged: a
// flagged book mints normally (flag policy 2026-12-01); hidden
// books are removed from search entirely. Like the hidden check,
// a KV outage fails CLOSED for Telegram books.
// OPDS books are never hidden (they have no post identity to
// report). User reports NEVER hide: an approved report sets
// `flag:` instead — the hidden key is owner-only.
//
// Drive visibility gate (WAVE 7 follow-up A4): a private/pending
// Drive library's book mints ONLY for its submitter (pending: +
// the owner) — 403 "private_library", no token, no quota burned.
// Same lookup and rule as the serve-side gate in
// send-to-kindle.js / read.js (driveBookLibrary + driveLibraryAllows,
// shared from this file), because the /k/ short link bypasses the
// serve side entirely. Public / legacy (no registry row) /
// unindexed file ids mint unchanged (fail open on no D1 / D1 error).
// A caller with no fingerprint has no identity and is refused a
// private book; the viewer id comes from opts.fp via
// viewerTgIdFromFp (mirrors drive-libraries.js verifyFingerprint).
//
// Mint caps (Kindle delivery, design §4.3 — same overLimit pattern
// as functions/api/send-to-kindle.js, same accepted KV race):
//   * 5 tokens/day per IP (all minting).
//   * 5 tokens/day per fingerprint (fp present — a catalog user).
//   * 5 tokens/day per IP when anonymous (no fp).
//   * Owner exemption (2026-12-05): a fingerprint that resolves
//     (server-side KV registry `fp:<fp>`) to RLIBOOK_OWNER_ID
//     skips all three counters — the owner has no mint limit. A
//     client-sent isOwner flag is never trusted.
//   The download cap is 5 books/day per user (2026-11-16: the
//   primary Kindle path is now Send-to-Kindle by email, which is
//   unlimited; the download path is the secondary route for
//   phone/computer users, capped at 5/day). A refused mint
//   (hidden / not configured) never burns quota: caps are checked
//   AFTER validation, hidden and config.
//   * No KV binding -> caps fail open (mint, count nothing), so a
//     missing KV binding never locks out legitimate users. Abuse in
//     that state is bounded by the 10-minute token life and the
//     proxy's own 30/min per-IP limit.
//
// Service-key exemption (E_LIMIT Option A, 2026-11-26): the bot
//   Worker mints from ONE shared egress IP, so the per-IP counter
//   above caps ALL bot deliveries at 5/day total across all users
//   (the per-fingerprint cap can never bind first for bot traffic).
//   A request carrying `Authorization: Bearer <DL_TOKEN_SERVICE_KEY>`
//   that matches the Pages secret EXACTLY (constant-time compare)
//   skips the per-IP counter only and is still counted against the
//   acting user's fingerprint cap (5/day) — the hidden gate still
//   runs first, unchanged. A wrong or missing key, or
//   an unset secret, falls through to the normal IP-counted path
//   (fail closed, no bypass, no error leak). Service-key mints are
//   counted best-effort in `dlt:svc:<YYYY-MM-DD>` for observability
//   only — that counter never refuses a mint. The bot is the only
//   caller that sends the header; browser / Mini App mints never
//   carry it and are unaffected.
//
// Short links: a minted token also writes `k:<code>` in KV (10-min
// TTL) pointing at the download target, and the response carries
// `short: "/k/<code>"`. The delivery page (/kindle/get) shows that
// short link. No KV binding -> short is null (the token + url are
// still returned). The code is random (16 chars); it carries no part
// of the token, so nothing secret ever appears in a URL or a log.
// SINGLE-USE (2026-11-16, reversal of D5): the /k/ resolver deletes
// the entry on first successful resolve (resolveAndConsumeShortLink),
// so a replay 404s. A failed first tap burns the link; the user
// mints a fresh one (1 of 5/day). The raw signed proxy URL inside
// the target stays replayable within its 10 minutes — closing that
// needs a proxy-repo change; the short link is the only link users
// ever see, so consuming it closes the realistic replay path.
//
// Env (Pages dashboard -> Settings -> Functions -> Environment variables;
// secrets, never in the repo, never in chat):
//   PROXY_SIGNING_KEY   (required) — the SAME value as the proxy's
//                         secret. Generate once (openssl rand -hex 32)
//                         and reuse it for both sides.
//   PROXY_BASE_URL      (Telegram books) — e.g.
//                         https://rlibook-download.injectcloud.space
//                         Unset -> Telegram minting still succeeds
//                         when the Bot API path can serve the book
//                         (TELEGRAM_BOT_TOKEN set + a tgfile2 cache
//                         entry, see functions/api/bot-dl.js);
//                         503 proxy_not_configured only when NEITHER
//                         path exists. OPDS minting is unaffected.
//   DL_TOKEN_SERVICE_KEY (optional — E_LIMIT Option A, 2026-11-26)
//                         the shared service secret the bot Worker
//                         sends as `Authorization: Bearer <key>` on
//                         dl-token mints. Same value must be set as
//                         the bot Worker secret. Unset = the
//                         exemption never triggers (normal IP-counted
//                         path for every caller). Generate once
//                         (openssl rand -hex 32); never in the repo,
//                         never in chat.
//   PROXY_TOKEN_TTL_SECONDS (optional, default 600, clamped 60..3600)
// KV binding (optional, same namespace the bot + OPDS feed use):
//   RLIBOOK_KV — flag keys `flag:<handle>:<post_id>` (badge only
//                since the flag policy 2026-12-01 — never a mint
//                gate), hidden keys `hidden:<handle>:<post_id>`
//                (owner /hide only — never set by user reports),
//                mint counters `dlt:*:<YYYY-MM-DD>`,
//                short links `k:<code>`.
//
// Free-tier friendly: 2 KV gets for the hidden check (per-book key
// + flags:all blob for hiddenSources, in parallel) + up to 2
// counter ops + 1 short-link write per mint, no catalog fetch, no
// heavy work. Zero D1 writes.

import { guardMint, downloadsKilled, takeMintCaps } from "./download-guard.js";
import SITE from "../../site/assets/site-config.js";

export const ALLOWED_FORMATS = new Set(["epub", "pdf", "mobi", "azw3", "kfx", "txt", "doc", "docx"]);
const DEFAULT_TTL_SECONDS = 600;
const SHORT_TTL_SECONDS = 600;
// Reader tokens (the plain-HTML reader, /read) live 1 hour: long
// enough to read several chapters, short enough that a shared link
// dies on its own. They are minted by /kindle/get and by
// /api/read-token, and verified by functions/read.js — never by the
// download proxy (the extra "k":"read" field makes the proxy reject
// them as download tokens, so a reader token can never download).
export const READER_TOKEN_TTL_SECONDS = 3600;
export const MINT_CAP_PER_IP = 5;
export const MINT_CAP_ANONYMOUS = 5;
export const MINT_CAP_FINGERPRINTED = 5;

// OPDS libraries — MIRRORED from functions/api/send-to-kindle.js
// (LIBS + resolveAcquisitionUrl). send-to-kindle.js is frozen (the
// email fallback is unchanged), so this file keeps its own copy;
// if a library is added there, add it here too. The id rules below
// are the same validation send-to-kindle.js applies before fetching.
export const OPDS_LIBS = {
  khazendar: { kind: "drive", label: "خازندار" },
  sahwa: { kind: "drive", label: "مكتبة صحوه" },
  electronic: { kind: "drive", label: "المكتبة الإلكترونية" },
  hindawi: { kind: "hindawi", label: "هنداوي" },
  doab: { kind: "doab", label: "DOAB" },
  // Drive-library books (WAVE 7, wave-7 child A): lib=drive&id=<Drive
  // file id> — the generic Drive entry send-to-kindle.js already has
  // (same label). This is the one-liner that unlocks Drive download
  // (/api/dl-token mint + /k/ short link to the uc URL), the reader
  // token (/api/read-token) and /read for kind='drive' search
  // results: parseBookParams + resolveOpdsAcquisitionUrl already
  // handle kind "drive" (uc download URL), so no new fetch path is
  // needed. The id rule is the same Drive file-id shape as the
  // other drive-kind libs (opdsIdOk below).
  drive: { kind: "drive", label: "مكتبة Drive" },
  // Live OPDS sources (2026-12-08): the id IS the direct file URL
  // (same shape as DOAB) — opdsIdOk / resolveOpdsAcquisitionUrl
  // already accept that for any non-drive/non-hindawi kind, so
  // these entries unlock the mint + /k/ short link + reader for
  // them with no new fetch path. The public-only gate lives in the
  // search backend (functions/opds/search.js), not here.
  ia: { kind: "ia", label: "Internet Archive" },
  ol: { kind: "ol", label: "Open Library" },
  gutenberg: { kind: "gutenberg", label: "Project Gutenberg" },
  wsar: { kind: "wsar", label: "Wikisource (Arabic)" },
};

function opdsIdOk(kind, id) {
  if (kind === "drive") return /^[A-Za-z0-9_-]{10,80}$/.test(id);
  if (kind === "hindawi") return /^\d{1,12}$/.test(id);
  // doab: the id IS the full file URL (from the search index).
  return id.length <= 2048 && /^https:\/\/[^\s]+$/.test(id);
}

/** Where an OPDS book file comes from — the same acquisition URLs as
 *  functions/api/send-to-kindle.js resolveAcquisitionUrl: Drive
 *  download, Hindawi EPUB, or the DOAB URL. Returns null for a bad
 *  lib/id. Exported so /kindle/get and /read share it. */
export function resolveOpdsAcquisitionUrl(lib, id) {
  const l = OPDS_LIBS[lib];
  if (!l || !id) return null;
  if (l.kind === "drive") {
    if (!/^[A-Za-z0-9_-]{10,80}$/.test(id)) return null;
    return "https://drive.google.com/uc?id=" + id + "&export=download";
  }
  if (l.kind === "hindawi") {
    if (!/^\d{1,12}$/.test(id)) return null;
    return "https://www.hindawi.org/books/" + id + ".epub";
  }
  if (id.length > 2048 || !/^https:\/\/[^\s]+$/.test(id)) return null;
  return id;
}

function b64urlEncode(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str) {
  const clean = String(str).replace(/-/g, "+").replace(/_/g, "/");
  const padded = clean + "=".repeat((4 - (clean.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function normalizeHandle(handle) {
  return (handle || "").trim().replace(/^@+/, "").toLowerCase();
}

function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export async function makeToken(signingKey, handle, postId, fmt, ttlSeconds, nowSeconds) {
  const exp = nowSeconds + ttlSeconds;
  // Sorted keys, no spaces — byte-identical to Python
  // json.dumps(payload, separators=(",", ":"), sort_keys=True).
  // p is a NUMBER for Telegram books (proxy-verified, byte-identical
  // to the old form) and a STRING for OPDS books (the book id).
  const pJson = typeof postId === "number" ? String(postId) : JSON.stringify(postId);
  const payloadJson = `{"exp":${exp},"f":${JSON.stringify(fmt)},"h":${JSON.stringify(handle)},"p":${pJson}}`;
  const payloadB64 = b64urlEncode(new TextEncoder().encode(payloadJson));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(signingKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(payloadB64),
  );
  return `v1.${payloadB64}.${b64urlEncode(new Uint8Array(sig))}`;
}

/** Mint a reader token for one parsed book (the /read gate).
 *  Same v1 scheme as makeToken, plus the "k":"read" purpose field,
 *  so a reader token is useless as a download token and vice versa.
 *  Single-book, 1-hour life (READER_TOKEN_TTL_SECONDS). No KV, no
 *  caps: reading is free and unlimited — the gate only proves the
 *  link came from /kindle/get or /api/read-token within the hour.
 *  `own` (personal books, 2026-11-16): when true the payload carries
 *  "o":1 — the reader treats the book as the user's own file (no
 *  download cap on the download mint that produced the link — and
 *  no flag gate anywhere, flag policy 2026-12-01). The flag is set
 *  ONLY from a server-side isPersonalBook check (fp + title against
 *  the private feed), never from a client claim. Exported for
 *  /kindle/get, /api/read-token and tests. */
export async function makeReaderToken(signingKey, handle, postId, fmt,
  ttlSeconds = READER_TOKEN_TTL_SECONDS, nowSeconds = Math.floor(Date.now() / 1000),
  own = false) {
  const exp = nowSeconds + ttlSeconds;
  const pJson = typeof postId === "number" ? String(postId) : JSON.stringify(postId);
  const payloadJson = `{"exp":${exp},"f":${JSON.stringify(fmt)},"h":${JSON.stringify(handle)},"k":"read","p":${pJson}${own ? `,"o":1` : ""}}`;
  const payloadB64 = b64urlEncode(new TextEncoder().encode(payloadJson));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(signingKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(payloadB64),
  );
  return `v1.${payloadB64}.${b64urlEncode(new Uint8Array(sig))}`;
}

/** Verify a reader token for one parsed book. The signature is
 *  checked FIRST (over the raw payload segment, before the payload
 *  is trusted at all); then expiry, purpose, format and the exact
 *  book identity. Any failure — bad shape, bad signature, expired,
 *  wrong book, wrong purpose — is false, never a throw. */
export async function verifyReaderToken(signingKey, token, book,
  nowSeconds = Math.floor(Date.now() / 1000)) {
  try {
    if (!signingKey || typeof token !== "string") return false;
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== "v1") return false;
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(signingKey),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const sigOk = await crypto.subtle.verify(
      "HMAC",
      key,
      b64urlDecode(parts[2]),
      new TextEncoder().encode(parts[1]),
    );
    if (!sigOk) return false;
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
    if (!payload || payload.k !== "read") return false;
    if (!Number.isFinite(payload.exp) || payload.exp <= nowSeconds) return false;
    if (payload.f !== book.fmt) return false;
    const handle = book.kind === "tg" ? book.handle : book.lib;
    const postId = book.kind === "tg" ? book.postId : book.id;
    if (payload.h !== handle) return false;
    if (String(payload.p) !== String(postId)) return false;
    return true;
  } catch {
    return false;
  }
}

/** Is this reader token a PERSONAL-book token (payload "o":1)?
 *  Verifies the signature + expiry + purpose first (the same checks
 *  as verifyReaderToken, minus the book-identity match — the caller
 *  already verified the token for THIS book). Any failure is false,
 *  never a throw. Used by /read for renewal: an own token renews
 *  without any flag check (there is no flag gate on renewal at
 *  all — flag policy 2026-12-01). */
export async function readerTokenOwn(signingKey, token,
  nowSeconds = Math.floor(Date.now() / 1000)) {
  try {
    if (!signingKey || typeof token !== "string") return false;
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== "v1") return false;
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(signingKey),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const sigOk = await crypto.subtle.verify(
      "HMAC",
      key,
      b64urlDecode(parts[2]),
      new TextEncoder().encode(parts[1]),
    );
    if (!sigOk) return false;
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
    if (!payload || payload.k !== "read") return false;
    if (!Number.isFinite(payload.exp) || payload.exp <= nowSeconds) return false;
    return payload.o === 1;
  } catch {
    return false;
  }
}

/** Mint an OPDS-download token for one Telegram book by D1 id
 *  (KOReader fix A, 2026-12-01): the per-book token behind the
 *  acquisition link in the OPDS Telegram feed
 *  (functions/opds/[[fp]].js). Same v1 HMAC scheme as makeToken,
 *  same PROXY_SIGNING_KEY — but the payload carries ONLY the D1
 *  row id + format + purpose, NEVER the channel handle: the feed
 *  must not leak channel names anywhere, not even inside a
 *  base64url payload anyone can decode. The "k":"opds-dl" purpose
 *  field makes the token useless as a proxy download token (the
 *  proxy's verify_token needs h/p/f) and as a reader token
 *  (k:"read") — it is valid ONLY at /api/opds-dl, which resolves
 *  the id to handle/post server-side and then mints the real
 *  proxy token itself. Single-book, short-lived (same TTL clamp
 *  as the download tokens). No KV, no caps: the feed only mints
 *  for a verified fingerprint, and the proxy still rate-limits
 *  the actual download. */
export async function makeOpdsDlToken(signingKey, bookId, fmt,
  ttlSeconds = DEFAULT_TTL_SECONDS, nowSeconds = Math.floor(Date.now() / 1000)) {
  const exp = nowSeconds + ttlSeconds;
  const payloadJson = `{"exp":${exp},"f":${JSON.stringify(fmt)},"id":${Number(bookId)},"k":"opds-dl"}`;
  const payloadB64 = b64urlEncode(new TextEncoder().encode(payloadJson));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(signingKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(payloadB64),
  );
  return `v1.${payloadB64}.${b64urlEncode(new Uint8Array(sig))}`;
}

/** Verify an OPDS-download token for one D1 book id + format.
 *  Signature first (over the raw payload segment, before the
 *  payload is trusted at all); then expiry, purpose, format and
 *  the exact book id. Any failure — bad shape, bad signature,
 *  expired, wrong book, wrong purpose — is false, never a throw. */
export async function verifyOpdsDlToken(signingKey, token, bookId, fmt,
  nowSeconds = Math.floor(Date.now() / 1000)) {
  try {
    if (!signingKey || typeof token !== "string") return false;
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== "v1") return false;
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(signingKey),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const sigOk = await crypto.subtle.verify(
      "HMAC",
      key,
      b64urlDecode(parts[2]),
      new TextEncoder().encode(parts[1]),
    );
    if (!sigOk) return false;
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
    if (!payload || payload.k !== "opds-dl") return false;
    if (!Number.isFinite(payload.exp) || payload.exp <= nowSeconds) return false;
    if (payload.f !== fmt) return false;
    if (payload.id !== Number(bookId)) return false;
    return true;
  } catch {
    return false;
  }
}

/** Is this book the caller's OWN (personal upload)? Verifies the
 *  server-side private feed: `fp:<fp>` -> { tg_id }, then
 *  `priv:<tg_id>` -> [{ title, ... }]. True when one private record
 *  has the same title (case-insensitive, trimmed). No KV binding,
 *  bad fingerprint, or no match -> false. A KV error fails CLOSED
 *  (false — the caller falls back to the library rules).
 *  KNOWN CAVEAT (title match, not identity): priv records carry no
 *  handle/post (OPDS FEED FINDING 1), so the match is by title only.
 *  A catalog book sharing a title with one of the user's private
 *  books is treated as the user's own copy (their own copy is what
 *  they read) — this matters only for the download cap, since the
 *  flag gate is gone for everyone (flag policy 2026-12-01). A
 *  future bot change recording handle/post/format in priv records
 *  would close the title-only caveat. */
export async function isPersonalBook(env, fp, title) {
  const fpClean = (fp || "").trim();
  const titleClean = (title || "").trim().toLowerCase();
  if (!fpClean || !titleClean) return false;
  const kv = env && env.RLIBOOK_KV;
  if (!kv) return false;
  try {
    const fpRec = await kv.get("fp:" + fpClean, "json");
    const tgId = fpRec && (fpRec.tg_id ?? fpRec.tgId);
    if (!tgId) return false;
    const priv = await kv.get("priv:" + tgId, "json");
    if (!Array.isArray(priv)) return false;
    return priv.some((r) => r && typeof r.title === "string"
      && r.title.trim().toLowerCase() === titleClean);
  } catch {
    return false;
  }
}

/** Validate book identity from query params. Two forms, plus the
 *  legacy Telegram form (h+p with no lib — the originally documented
 *  /api/dl-token route, kept working):
 *    lib=tg & h=<handle> & p=<post_id>   -> { kind: "tg", handle, postId, fmt }
 *    h=<handle> & p=<post_id> (no lib)   -> same (legacy)
 *    lib=<opds slug> & id=<book id>      -> { kind: "opds", lib, id, fmt }
 *  `defaultFormat` fills in a missing f= (the delivery page and the
 *  reader default to epub); without it a missing/invalid f is
 *  bad_format. Returns { ok: false, error } on the first bad field.
 *  Exported for /kindle/get and /read, which validate identically. */
export function parseBookParams(params, opts = {}) {
  const lib = (params.get("lib") || "").trim().toLowerCase();
  const fmtRaw = (params.get("f") || "").trim().toLowerCase();
  const fmt = fmtRaw || (opts.defaultFormat || "");
  if (!ALLOWED_FORMATS.has(fmt)) {
    return { ok: false, error: "bad_format" };
  }
  const isTg = lib === "tg" || (!lib && (params.get("h") || params.get("p")));
  if (isTg) {
    const handle = normalizeHandle(params.get("h"));
    const postRaw = (params.get("p") || "").trim();
    // A "handle" here is a channel KEY: a public Telegram handle OR a
    // private-channel slug (jami-al-kutub-al-musawwara, bookstoragebox,
    // dar-maana, al-suhuf-wal-majallat-al-ajnabiya). Slugs contain
    // hyphens, so the pattern allows "-" — rejecting it made /kindle/get
    // 400 for private channels while public handles minted fine. The
    // download proxy resolves a slug to its numeric channel id through
    // its entity map; this function only validates shape.
    if (!/^[a-z0-9_-]{3,64}$/.test(handle)) {
      return { ok: false, error: "bad_handle" };
    }
    if (!/^\d{1,10}$/.test(postRaw)) {
      return { ok: false, error: "bad_post_id" };
    }
    const postId = Number(postRaw);
    if (!Number.isSafeInteger(postId) || postId < 1) {
      return { ok: false, error: "bad_post_id" };
    }
    return { ok: true, kind: "tg", handle, postId, fmt };
  }
  const libInfo = OPDS_LIBS[lib];
  if (!libInfo) {
    return { ok: false, error: "bad_lib" };
  }
  const id = (params.get("id") || "").trim();
  if (!id || !opdsIdOk(libInfo.kind, id)) {
    return { ok: false, error: "bad_id" };
  }
  return { ok: true, kind: "opds", lib, id, fmt };
}

/** Flag check for one Telegram book. True = flagged. Flag policy
 *  2026-12-01: the answer is a 🚩 badge only — it is NOT a delivery
 *  gate (mintTokenForBook no longer calls this). No KV binding ->
 *  false. A KV error -> TRUE (fail closed: an outage must never
 *  clear a badge that might belong there). OPDS books are never
 *  flagged and never reach this function. */
export async function isFlaggedBook(env, handle, postId) {
  if (!env.RLIBOOK_KV) return false;
  try {
    const v = await env.RLIBOOK_KV.get(`flag:${handle}:${postId}`);
    return v !== null && v !== undefined;
  } catch {
    return true;
  }
}

/** Flag check for one Drive-kind book (lib=drive,
 *  khazendar, sahwa, electronic — WAVE 7 follow-up A2). True =
 *  flagged. Flag policy 2026-12-01: badge only, not a delivery
 *  gate (mintTokenForBook no longer calls this). Same shape as
 *  isFlaggedBook: no KV binding -> false, a KV error -> TRUE
 *  (fail closed). The key is
 *  `flag:drive:<fileId>` — the same key tg-search.js flags Drive
 *  rows with (driveFlagKey) and send-to-kindle.js checks for
 *  lib=drive. One key covers the file under ANY drive-kind lib:
 *  the flag is on the Drive file, not the library that listed it.
 *  Hindawi / DOAB books never reach this function (never flagged). */
export async function isFlaggedDriveBook(env, fileId) {
  if (!env.RLIBOOK_KV) return false;
  try {
    const v = await env.RLIBOOK_KV.get(`flag:drive:${fileId}`);
    return v !== null && v !== undefined;
  } catch {
    return true;
  }
}

/** The canonical D1 `books.url` for a Drive file id (see
 *  telegram/tbi/drive_index.py to_book: every kind='drive' row is
 *  stored as https://drive.google.com/file/d/<fileId>/view, with
 *  source='drive:<folderId>'). Moved here from send-to-kindle.js
 *  (WAVE 7 follow-up A4) so the mint side shares the serve side's
 *  lookup — one definition, same semantics everywhere. */
export function driveFileUrl(fileId) {
  return "https://drive.google.com/file/d/" + fileId + "/view";
}

/** Look up the Drive library a file id belongs to (WAVE 7).
 *
 *  fileId -> D1 `books` (kind='drive', url = the canonical form
 *  above) -> source 'drive:<folderId>' -> D1 `drive_libraries`
 *  (visibility + submitter_tg_id). Returns { folderId, visibility,
 *  submitter } or null when the file is not an indexed Drive book
 *  (unknown id, a non-Drive URL shape, no D1 binding, or a D1
 *  error). Null means "no library to protect" and the caller
 *  treats it as public — see driveLibraryAllows for the fail-open
 *  posture. Two cheap indexed D1 reads (the url equality uses
 *  idx_books_url; the registry lookup is a PK read), never a scan.
 */
export async function driveBookLibrary(db, fileId) {
  if (!db || typeof db.prepare !== "function") return null;
  if (!/^[A-Za-z0-9_-]{10,80}$/.test(fileId || "")) return null;
  try {
    const row = await db.prepare(
      "SELECT source FROM books WHERE kind = 'drive' AND url = ? LIMIT 1",
    ).bind(driveFileUrl(fileId)).first();
    if (!row || !row.source) return null;
    const m = /^drive:([A-Za-z0-9_-]{10,64})$/.exec(String(row.source));
    if (!m) return null;
    const folderId = m[1];
    const reg = await db.prepare(
      "SELECT visibility, submitter_tg_id FROM drive_libraries WHERE folder_id = ? LIMIT 1",
    ).bind(folderId).first();
    // No registry row = a legacy library (khazendar / sahwa /
    // electronic, or Oriental Music before the registry existed):
    // public, by the same rule every other reader uses.
    if (!reg) return { folderId, visibility: "public", submitter: 0 };
    return {
      folderId,
      visibility: String(reg.visibility || "public").toLowerCase(),
      submitter: Number(reg.submitter_tg_id) || 0,
    };
  } catch {
    return null; // D1 hiccup: fail open — see driveLibraryAllows.
  }
}

/** May this viewer (Telegram id, or null when unknown) receive a
 *  book from this Drive library? Same rule as /api/drive-libraries
 *  and tg-search.js: public for everyone; private for its submitter
 *  only; pending_public for the submitter + the owner. A null lib
 *  (not an indexed Drive book, or the D1 lookup failed) allows —
 *  the fail-open posture matches the serve-side gate: during a D1
 *  outage the gate cannot run, and closing ALL Drive mints/sends
 *  whenever D1 hiccups would break the public libraries too. The
 *  residual risk is documented in send-to-kindle.js: "private" is
 *  unlisted, not access-controlled — the uc fetch itself needs only
 *  the file id, and the file must be "Anyone with the link" public
 *  for the fetch to work at all. An unknown visibility value is
 *  treated as public (legacy rule).
 */
export function driveLibraryAllows(lib, viewerTgId, ownerTgId) {
  if (!lib) return true;
  if (lib.visibility === "public") return true;
  // Removed / unavailable deny everyone — even the submitter and the
  // owner: the books stay hidden until the library is re-added
  // (removed) or the folder is shared again (unavailable). This closes
  // the fail-open fall-through at the bottom for these two states;
  // genuinely unknown values still fall through as public (legacy).
  if (lib.visibility === "removed" || lib.visibility === "unavailable") return false;
  const isSubmitter = !!(viewerTgId && lib.submitter && viewerTgId === lib.submitter);
  if (lib.visibility === "private") return isSubmitter;
  if (lib.visibility === "pending_public") {
    return isSubmitter || !!(viewerTgId && ownerTgId && viewerTgId === ownerTgId);
  }
  return true;
}

const FP_RE = /^[A-Za-z0-9_-]{22}$/;

/** Resolve a catalog fingerprint to the viewer's Telegram id (WAVE
 *  7 follow-up A4 — the mint-side visibility gate). Mirrors
 *  functions/api/drive-libraries.js verifyFingerprint exactly: the
 *  fingerprint must be 22 chars, KV `fp:<fp>` -> { tg_id }, and
 *  anything missing, malformed or erroring is null (unknown viewer),
 *  never a throw. A null viewer is refused a private book by
 *  driveLibraryAllows, so a bad fingerprint can never mint one. */
export async function viewerTgIdFromFp(env, fp) {
  if (!FP_RE.test(fp || "")) return null;
  const kv = env && env.RLIBOOK_KV;
  if (!kv || typeof kv.get !== "function") return null;
  try {
    const raw = await kv.get("fp:" + fp);
    if (!raw) return null;
    const v = JSON.parse(raw);
    const id = v && Number(v.tg_id);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

/** Is this fingerprint the owner's? (Owner exemption, 2026-12-05.)
 *  Resolves the fingerprint to a Telegram id through the
 *  server-side KV registry `fp:<fp>` -> { tg_id } — the mapping
 *  the bot writes (ensureFingerprint, derived from CATALOG_SECRET)
 *  when it issues the fingerprint — and compares it with
 *  RLIBOOK_OWNER_ID. A client-sent `isOwner` flag is NEVER
 *  trusted: only the server-side registry proves the identity, and
 *  a fingerprint that resolves to nobody (or to another user) is
 *  not the owner. Passing needs the owner's actual 22-char
 *  fingerprint — the same bearer identity that already guards the
 *  owner's private books and OPDS feed — and guessing it is
 *  infeasible (HMAC output). No CATALOG_SECRET is needed here:
 *  the registry IS the CATALOG_SECRET-derived proof, and it stays
 *  correct when the owner regenerates the fingerprint (salt),
 *  where recomputing the fingerprint from the secret would
 *  silently go stale. */
export async function isOwnerFingerprint(env, fp) {
  if (!fp) return false;
  const ownerRaw = Number((env.RLIBOOK_OWNER_ID || env.OWNER_TG_ID) || 0);
  if (!Number.isSafeInteger(ownerRaw) || ownerRaw <= 0) return false;
  const tgId = await viewerTgIdFromFp(env, fp);
  return tgId !== null && tgId === ownerRaw;
}

function sanitizeIp(ip) {
  return (ip || "unknown").trim().slice(0, 64).replace(/[^A-Za-z0-9.:-]/g, "_");
}

function clampTtl(env) {
  let ttl = Number(env.PROXY_TOKEN_TTL_SECONDS || DEFAULT_TTL_SECONDS);
  if (!Number.isFinite(ttl)) ttl = DEFAULT_TTL_SECONDS;
  return Math.max(60, Math.min(3600, Math.floor(ttl)));
}

/** The owner-hidden source handles from a flags:all blob value (the
 *  raw KV string, or an already-parsed object): a Set of lowercase
 *  handles, no @. The bot writes `hiddenSources: ["handle", ...]`
 *  into the blob; anything absent, malformed or not handle-shaped
 *  yields an empty set — the per-book `hidden:` key check in
 *  isHiddenBook stays authoritative either way. Exported for tests.
 *  (Kept local to this file, like tg-search.js's parseFlagsBlob, so
 *  each Function file can be published on its own.) */
export function hiddenSourcesFromFlagsBlob(raw) {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return new Set();
    }
  }
  const out = new Set();
  if (!value || typeof value !== "object" || !Array.isArray(value.hiddenSources)) return out;
  for (const e of value.hiddenSources) {
    if (typeof e !== "string") continue;
    const h = e.trim().replace(/^@+/, "").toLowerCase();
    if (/^[a-z0-9_-]{1,64}$/.test(h)) out.add(h);
  }
  return out;
}

/** Hidden check for one Telegram book (owner-only /hide,
 *  Workstream 2b). True = hidden/removed, no token. Two layers, one
 *  parallel KV read each: the per-book `hidden:<handle>:<post_id>`
 *  key, and the owner-hidden SOURCES list (`hiddenSources` in the
 *  flags:all blob — every book from a listed handle is refused,
 *  matching tg-search.js, which drops them from search). Same shape
 *  as isFlaggedBook: no KV binding -> false, a KV error -> TRUE
 *  (fail closed: an outage must never mint a token for a book that
 *  might be hidden). A missing/malformed blob only loses the source
 *  layer; the per-book key still decides. OPDS books are never
 *  hidden and never reach this function. Reports never set the
 *  hidden key. Every delivery gate calls this (mint, read-token,
 *  bot-dl, opds-dl, tg-send, convert-book, private-dl, read.js,
 *  send-to-kindle), so wiring the source layer here covers them
 *  all. */
export async function isHiddenBook(env, handle, postId) {
  if (!env.RLIBOOK_KV) return false;
  try {
    const [v, blob] = await Promise.all([
      env.RLIBOOK_KV.get(`hidden:${handle}:${postId}`),
      env.RLIBOOK_KV.get("flags:all"),
    ]);
    if (v !== null && v !== undefined) return true;
    const h = String(handle || "").trim().replace(/^@+/, "").toLowerCase();
    return !!h && hiddenSourcesFromFlagsBlob(blob).has(h);
  } catch {
    return true;
  }
}

/** Constant-time string equality (E_LIMIT Option A): the compare
 *  runs over every character so a wrong key does not fail faster
 *  than a nearly-right one. A length mismatch returns false (the
 *  key length is not itself secret). Never throws. */
export function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Is this request an authenticated bot-service mint (E_LIMIT
 *  Option A)? True only when env.DL_TOKEN_SERVICE_KEY is set AND
 *  the request carries `Authorization: Bearer <key>` matching it
 *  exactly. Anything else — missing secret, missing header, wrong
 *  scheme, wrong key — is false: the caller falls through to the
 *  normal IP-counted path. The header value is never logged. */
export function isServiceKeyRequest(request, env) {
  const expected = (env.DL_TOKEN_SERVICE_KEY || "").trim();
  if (!expected) return false;
  const header = request.headers.get("authorization") || "";
  if (!header.toLowerCase().startsWith("bearer ")) return false;
  return timingSafeEqual(header.slice(7).trim(), expected);
}

/** Mint a download token for one parsed book. The single minting
 *  implementation shared by GET /api/dl-token and the delivery page
 *  (/kindle/get). Order matters: config and hidden refusals happen
 *  BEFORE any counter is taken, so a refused mint never burns quota
 *  (a flag never refuses a mint — flag policy 2026-12-01: the 🚩
 *  badge is not a delivery gate).
 *  `opts.ip` is the client IP (cf-connecting-ip); `opts.fp` is the
 *  catalog fingerprint when present. Every user gets 5 downloads/day
 *  (per IP and per fingerprint — the same 5/day budget either way).
 *  `opts.service` (E_LIMIT Option A, 2026-11-26): when true the
 *  request authenticated with DL_TOKEN_SERVICE_KEY (checked in
 *  onRequest via isServiceKeyRequest, never trusted from the
 *  caller) — the per-IP counter is SKIPPED (the bot Worker's single
 *  egress IP must not cap all bot deliveries) while the
 *  fingerprint/anonymous user cap below STILL applies, and the
 *  hidden gate above still runs first. A service mint is
 *  counted best-effort in `dlt:svc:<date>` for observability only.
 *  `opts.own` (personal books, 2026-11-16): when true the book is
 *  the caller's own file (server-verified via isPersonalBook, never
 *  a client claim) — the mint counters are SKIPPED (your own file:
 *  no cap). The hidden check still applies: an owner-hidden book
 *  stays hidden even for its owner. Returns { ok: true, token,
 *  exp, ttl, url } or { ok: false, status, error } with error one
 *  of: not_configured, proxy_not_configured, hidden,
 *  private_library, mint_cap_ip, mint_cap_user.
 *  `url` is the /api/bot-dl route for Telegram books (2026-12-15:
 *  Bot API first for cached <=20MiB books, proxy fallback, explicit
 *  degraded 503 when the proxy is dead — see bot-dl.js; the token
 *  carries the identity, so no handle appears in the URL), ABSOLUTE
 *  (SITE.ORIGIN + path): the Telegram bot Worker fetches data.url
 *  server-side, where a relative URL throws and breaks in-bot book
 *  sending (regression fixed 2026-12-15); null
 *  for OPDS books (see the file header). `proxyUrl` keeps the old
 *  signed proxy URL for callers that fetch server-side (null when
 *  the proxy base is unset or the book is OPDS). */
export async function mintTokenForBook(env, book, opts = {}) {
  const signingKey = (env.PROXY_SIGNING_KEY || "").trim();
  if (!signingKey) {
    return { ok: false, status: 503, error: "not_configured" };
  }
  const base = (env.PROXY_BASE_URL || "").trim().replace(/\/+$/, "");
  if (book.kind === "tg" && !base) {
    // No proxy configured: the mint still succeeds when the Bot
    // API path can serve this book (bot token + tgfile2 cache —
    // bot-dl.js). Size is only known at download time; an
    // over-20MiB cached book then gets the explicit degraded
    // 503 instead of a mint refusal. Neither path -> refuse
    // BEFORE any counter, as before.
    const botToken = (env.TELEGRAM_BOT_TOKEN || "").trim();
    let cached = null;
    if (botToken && env.RLIBOOK_KV) {
      try {
        cached = await env.RLIBOOK_KV.get(
          `tgfile3:${book.handle}:${book.postId}:${book.fmt}`);
        if (!cached) {
          cached = await env.RLIBOOK_KV.get(
            `tgfile2:${book.handle}:${book.postId}:${book.fmt}`);
        }
      } catch { cached = null; }
    }
    if (!cached) {
      return { ok: false, status: 503, error: "proxy_not_configured" };
    }
  }
  const own = opts.own === true;
  // No flag gate here (flag policy 2026-12-01): a flagged book
  // mints like any other — the flag is a 🚩 badge only. The
  // isFlaggedBook / isFlaggedDriveBook helpers are still exported
  // (badge reads and tests), they are just not a delivery gate.
  // The hidden check below stays Telegram-only: there is no
  // `hidden:drive:` mechanism (tg-search / send-to-kindle flag
  // Drive rows only, never hide them).
  if (book.kind === "tg" && (await isHiddenBook(env, book.handle, book.postId))) {
    return { ok: false, status: 403, error: "hidden" };
  }
  // Drive visibility gate (WAVE 7 follow-up A4 — the mint-side
  // counterpart of the serve-side gate in send-to-kindle.js /
  // read.js). A non-submitter minting a dl-token for a private
  // Drive book got a /k/ short link resolving straight to the uc
  // URL — the serve-side gates never see it, so the mint IS the
  // enforcement point for downloads. Same placement as the hidden
  // gate above (before any counter, so a refused mint never burns
  // quota), same OPDS_LIBS kind condition, same lookup
  // (driveBookLibrary) and rule (driveLibraryAllows) as the serve
  // side, so mint and serve can never disagree. The viewer id
  // comes from opts.fp (the catalog fingerprint, resolved via
  // viewerTgIdFromFp); a caller with no fingerprint has no
  // identity and is refused a private book. Public / legacy (no
  // registry row) / unindexed file ids mint unchanged (fail open,
  // per driveLibraryAllows). `!own` is the same personal-book rule
  // as the hidden gate: your own file (server-verified) skips it.
  if (!own && book.kind === "opds" && OPDS_LIBS[book.lib] && OPDS_LIBS[book.lib].kind === "drive") {
    const viewerTgId = await viewerTgIdFromFp(env, opts.fp);
    const ownerRaw = Number((env.RLIBOOK_OWNER_ID || env.OWNER_TG_ID) || 0);
    const ownerTgId = Number.isSafeInteger(ownerRaw) && ownerRaw > 0 ? ownerRaw : 0;
    const libInfo = await driveBookLibrary(env.TG_D1, book.id);
    if (!driveLibraryAllows(libInfo, viewerTgId, ownerTgId)) {
      return { ok: false, status: 403, error: "private_library" };
    }
  }

  const ttl = clampTtl(env);
  const now = Math.floor(Date.now() / 1000);

  // Mint caps — KV-bound only; without KV they fail open (mint,
  // count nothing). The IP cap is checked first; if the user cap
  // then refuses, the IP count is refunded. SKIPPED entirely for
  // own books (opts.own): your own file costs no quota — and for
  // the owner (ownerMint below): the owner's own mints cost no
  // quota either. The hidden / private-library gates above still
  // ran first, so neither exemption can mint a hidden book.
  // E_LIMIT Option A: a service-key mint (opts.service) skips the
  // IP counter only — the per-user cap below still binds, so one
  // identity can never mint unboundedly. The svc observability
  // counter is best-effort and never refuses.
  const service = opts.service === true;
  // Owner exemption (2026-12-05): the owner's fingerprint (proved
  // server-side via the KV registry — isOwnerFingerprint, never a
  // client claim) skips the daily counters entirely.
  const ownerMint = await isOwnerFingerprint(env, opts.fp);
  // Download-path protection (2026-12-15): kill switch for every
  // mint; per-IP minute rate + global daily quota for non-own
  // mints (service-key mints skip the rate, owner skips refusal).
  if (own) {
    if (await downloadsKilled(env)) {
      return { ok: false, status: 503, error: "downloads_paused" };
    }
  } else {
    const guard = await guardMint(env, { ip: opts.ip, service, owner: ownerMint });
    if (guard) return { ok: false, status: guard.status, error: guard.error };
  }
  if (!own && !ownerMint) {
    // Daily mint caps atomically in the bot Durable Object
    // (2026-12-15; KV read-modify-write let a parallel burst
    // through). KV fallback inside takeMintCaps only when the
    // guard endpoint is unreachable.
    const ip = sanitizeIp(opts.ip);
    const fp = (opts.fp || "").trim().slice(0, 128);
    const caps = await takeMintCaps(env, {
      ip,
      userKey: fp ? "fp:" + fp : "anon:" + ip,
      service,
      ipLimit: MINT_CAP_PER_IP,
      userLimit: fp ? MINT_CAP_FINGERPRINTED : MINT_CAP_ANONYMOUS,
    });
    if (caps) return { ok: false, status: caps.status, error: caps.error };
  }

  const handle = book.kind === "tg" ? book.handle : book.lib;
  const postId = book.kind === "tg" ? book.postId : book.id;
  const token = await makeToken(signingKey, handle, postId, book.fmt, ttl, now);
  const exp = now + ttl;
  const dlUrl = book.kind === "tg"
    ? SITE.ORIGIN + "/api/bot-dl?t=" + encodeURIComponent(token)
    : null;
  const proxyUrl = book.kind === "tg" && base
    ? `${base}/dl?h=${encodeURIComponent(handle)}&p=${postId}&f=${encodeURIComponent(book.fmt)}&t=${encodeURIComponent(token)}`
    : null;
  return { ok: true, token, exp, ttl, url: dlUrl, proxyUrl };
}

const SHORT_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** A random 16-char short-link code. Random, not derived from the
 *  token — no part of the token ever appears in a URL or a log. */
export function makeShortCode() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let code = "";
  for (const b of bytes) code += SHORT_ALPHABET[b % SHORT_ALPHABET.length];
  return code;
}

/** Store a short-link entry: `k:<code>` -> { v: 1, url, exp } with a
 *  10-minute TTL (the entry dies on its own; the token inside the
 *  target URL also expires). Returns true when stored.
 *  `opts` (compression, 2026-12-01 — direct download + KOReader):
 *  { dpi, filename } — dpi is 150 | 100 | 72 (a chosen DPI; "orig"
 *  stores nothing, i.e. today's behaviour exactly) and only for a
 *  PDF/EPUB book; fmt is always the book's format and filename the
 *  download name for the compressed route's Content-Disposition.
 *  The /k/ resolver 302s a dpi entry to /api/dl-compressed?c=<code>
 *  WITHOUT consuming it (that route consumes); a plain entry
 *  resolves + consumes exactly as before. */
export async function storeShortLink(env, code, targetUrl, exp, opts = {}) {
  if (!env.RLIBOOK_KV) return false;
  try {
    const entry = { v: 1, url: targetUrl, exp };
    const dpi = opts && opts.dpi;
    const fmt = opts && opts.fmt;
    if ((fmt === "pdf" || fmt === "epub")
      && (dpi === 150 || dpi === 100 || dpi === 72)) {
      entry.dpi = dpi;
    }
    if (typeof fmt === "string" && fmt) entry.fmt = fmt.slice(0, 16);
    if (typeof opts.filename === "string" && opts.filename.trim()) {
      entry.fn = opts.filename.trim().slice(0, 200);
    }
    await env.RLIBOOK_KV.put("k:" + code,
      JSON.stringify(entry),
      { expirationTtl: SHORT_TTL_SECONDS });
    return true;
  } catch {
    return false;
  }
}

/** Resolve a short code to its target, or null when unknown, expired
 *  or malformed. Expired entries are null even if KV has not evicted
 *  them yet (the TTL deletes them within 10 minutes anyway).
 *  READ-ONLY: it does not consume the link — the /k/ resolver uses
 *  resolveAndConsumeShortLink below. Tests use this one. */
export async function resolveShortLink(env, code) {
  if (!env.RLIBOOK_KV) return null;
  let entry = null;
  try {
    entry = await env.RLIBOOK_KV.get("k:" + code, "json");
  } catch {
    return null;
  }
  if (!entry || entry.v !== 1 || typeof entry.url !== "string" || !entry.url) return null;
  if (!Number.isFinite(entry.exp) || entry.exp * 1000 <= Date.now()) return null;
  return {
    url: entry.url,
    exp: entry.exp,
    dpi: entry.dpi,
    fmt: entry.fmt,
    fn: entry.fn,
  };
}

/** Resolve AND CONSUME a short code: the first successful resolve
 *  deletes `k:<code>` from KV, so a replay (a shared or re-tapped
 *  link) 404s. This is the single-use gate the /k/ resolver uses
 *  (2026-11-16: REVERSAL of design decision D5 — D5 kept links
 *  re-usable for 10 minutes on the grounds that a failed first tap
 *  would burn the link; the research review concluded a single-use
 *  link + per-device 5/day budget is the stronger free-tier gate.
 *  Tradeoff, stated plainly: a failed first tap (a dropped download)
 *  DOES burn the link — the user mints a fresh one from the delivery
 *  page, costing 1 of their 5/day. A delete failure never blocks the
 *  redirect: the 10-minute expiry still bounds the link.
 *  HONEST LIMIT: KV has no atomic get-and-delete, so two requests in
 *  the same instant can both read before either deletes. Single-use
 *  holds for every normal tap/share/replay; it is not a cryptographic
 *  guarantee. AND the raw signed proxy URL inside the target is
 *  itself replayable within its 10-minute life — true single-use of
 *  the underlying token needs a change in the download-proxy repo
 *  (out of scope here); the short link is the only link users see,
 *  so consuming it closes the realistic replay path. */
export async function resolveAndConsumeShortLink(env, code) {
  const entry = await resolveShortLink(env, code);
  if (!entry) return null;
  if (env.RLIBOOK_KV) {
    try {
      await env.RLIBOOK_KV.delete("k:" + code);
    } catch {
      // Delete failed — the redirect still happens; the entry dies
      // on its 10-minute TTL. Never fail a legitimate download.
    }
  }
  return entry;
}

/** Build the short link for a freshly minted token: the download
 *  target is the /api/bot-dl route for Telegram books and the public
 *  acquisition URL for OPDS books. Returns "/k/<code>" or null when
 *  there is no KV binding, no target, or the store failed — in which
 *  case the caller falls back to showing the target URL itself.
 *  `opts` (compression, 2026-12-01): { dpi, filename } — forwarded
 *  to storeShortLink (a numeric dpi is stored only for PDF/EPUB;
 *  "orig" / absent stores nothing, i.e. today's behaviour). */
export async function issueShortLink(env, book, mintResult, opts = {}) {
  if (!env.RLIBOOK_KV) return null;
  const target = book.kind === "tg"
    ? mintResult.url
    : resolveOpdsAcquisitionUrl(book.lib, book.id);
  if (!target) return null;
  const code = makeShortCode();
  if (!(await storeShortLink(env, code, target, mintResult.exp,
    { dpi: opts.dpi, fmt: book.fmt, filename: opts.filename }))) return null;
  return "/k/" + code;
}

/** Verify a DOWNLOAD token (the v1 proxy token makeToken mints)
 *  without a known book: the signature is checked FIRST (over the
 *  raw payload segment, before the payload is trusted at all);
 *  then expiry, format, and the identity shape. Returns the
 *  verified identity { handle, postId, fmt }, or null on ANY
 *  failure — bad shape, bad signature, expired, bad format, a
 *  READER token (payload "k":"read" — a reader token can never
 *  download), never a throw. The caller rebuilds the proxy URL
 *  from the identity + the token itself. Used by
 *  /api/dl-compressed for the OPDS signed-blob path (?b=<token>):
 *  the token is opaque base64url in the URL, so no channel handle
 *  ever appears in a feed link. Exported for tests. */
export async function verifyDownloadToken(signingKey, token,
  nowSeconds = Math.floor(Date.now() / 1000)) {
  try {
    if (!signingKey || typeof token !== "string") return null;
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== "v1") return null;
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(signingKey),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const sigOk = await crypto.subtle.verify(
      "HMAC",
      key,
      b64urlDecode(parts[2]),
      new TextEncoder().encode(parts[1]),
    );
    if (!sigOk) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
    if (!payload || typeof payload !== "object") return null;
    if (payload.k !== undefined) return null; // reader token, never a download
    if (!Number.isFinite(payload.exp) || payload.exp <= nowSeconds) return null;
    if (typeof payload.f !== "string" || !ALLOWED_FORMATS.has(payload.f)) return null;
    const handle = typeof payload.h === "string" ? payload.h : "";
    if (!/^[a-z0-9_-]{3,64}$/.test(handle)) return null;
    const postId = Number(payload.p);
    if (!Number.isSafeInteger(postId) || postId < 1) return null;
    return { handle, postId, fmt: payload.f };
  } catch {
    return null;
  }
}

// --- Opaque download-proxy picks (2026-12-15 — source-leak closure)
// The bot's download button is `<site>/dl/<token>` (128 random
// bits, no payload); the pick rides in the shared KV under
// `dlp:<token>` (24 h TTL, written by the bot's Store.setDlProxy)
// and is resolved HERE, server-side, so the channel handle /
// external source URL never reaches the browser — not in the
// button URL a long-press reveals, not in a link preview.
//   { kind: "tg",  handle, postId, format, title }
//   { kind: "ext", url, format, title }
// dlProxyParams rewrites a `?dlp=<token>` query into the classic
// lib=tg&h=&p=&f=&t= params every endpoint already parses; it
// returns the params unchanged when no dlp is present, and null
// when the token is unknown/expired/not a Telegram pick (the
// caller answers its neutral expired response).
export const DL_PROXY_TOKEN_RE = /^[0-9a-f]{32}$/;

export async function resolveDlProxy(env, token) {
  if (!DL_PROXY_TOKEN_RE.test(token || "") || !env || !env.RLIBOOK_KV) return null;
  let pick;
  try {
    pick = await env.RLIBOOK_KV.get("dlp:" + token, "json");
  } catch {
    return null;
  }
  if (!pick || typeof pick !== "object") return null;
  if (pick.kind === "tg") {
    const handle = String(pick.handle || "").trim().toLowerCase();
    const postId = String(pick.postId || "").trim();
    if (!/^[a-z0-9_-]{3,64}$/.test(handle) || !/^\d{1,10}$/.test(postId)) return null;
    return {
      kind: "tg", handle, postId,
      format: String(pick.format || "").trim().toLowerCase(),
      title: String(pick.title || "").slice(0, 200),
    };
  }
  if (pick.kind === "ext") {
    const url = String(pick.url || "").trim();
    if (!/^https:\/\//i.test(url)) return null;
    return {
      kind: "ext", url,
      format: String(pick.format || "").trim().toLowerCase(),
      title: String(pick.title || "").slice(0, 200),
    };
  }
  return null;
}

export async function dlProxyParams(env, params) {
  const dlp = (params.get("dlp") || "").trim();
  const bref = (params.get("b") || "").trim();
  if (bref && !dlp) {
    const { resolveBookRef } = await import("./book-ref.js");
    const pick = await resolveBookRef(env, bref);
    if (!pick) return null;
    const out = new URLSearchParams(params);
    out.delete("b");
    out.set("lib", pick.lib);
    if (pick.h) { out.set("h", pick.h); out.set("p", pick.p); }
    if (pick.id) out.set("id", pick.id);
    if (pick.fmt && !out.get("f")) out.set("f", pick.fmt);
    if (pick.title && !out.get("t")) out.set("t", pick.title);
    return out;
  }
  if (!dlp) return params;
  const pick = await resolveDlProxy(env, dlp);
  if (!pick || pick.kind !== "tg") return null;
  const out = new URLSearchParams(params);
  out.delete("dlp");
  out.set("lib", "tg");
  out.set("h", pick.handle);
  out.set("p", pick.postId);
  if (pick.format) out.set("f", pick.format);
  if (pick.title && !out.get("t")) out.set("t", pick.title);
  return out;
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "GET") {
    return json(405, { ok: false, error: "method_not_allowed" });
  }

  const url = new URL(request.url);
  const params = await dlProxyParams(env, url.searchParams);
  if (!params) return json(404, { ok: false, error: "expired" });
  const book = parseBookParams(params);
  if (!book.ok) {
    return json(400, { ok: false, error: book.error });
  }

  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const fp = (params.get("fp") || "").trim();
  // Personal books (2026-11-16): `fp` + `t` (title) let the caller
  // prove the book is their own upload — verified server-side
  // against the private feed (isPersonalBook), never trusted from
  // the claim alone. Own books skip the mint caps in
  // mintTokenForBook (the hidden check still applies).
  const own = await isPersonalBook(env, fp, params.get("t") || "");
  // E_LIMIT Option A: the service key is verified here, server-side,
  // and passed to mintTokenForBook as a boolean — the caller can
  // never claim it. Wrong/missing key = normal IP-counted path.
  const service = isServiceKeyRequest(request, env);
  const result = await mintTokenForBook(env, book, { ip, fp, own, service });
  if (!result.ok) {
    return json(result.status, { ok: false, error: result.error });
  }

  const short = await issueShortLink(env, book, result);
  return json(200, {
    ok: true,
    token: result.token,
    exp: result.exp,
    ttl: result.ttl,
    url: result.url,
    proxy_url: result.proxyUrl || null,
    short,
  });
}
