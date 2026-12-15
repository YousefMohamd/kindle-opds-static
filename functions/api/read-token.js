// Cloudflare Pages Function: reader-token issuer (RliBook).
// Route: GET /api/read-token?lib=<slug>&id=<book id>&f=<fmt>
//        GET /api/read-token?lib=tg&h=<handle>&p=<post_id>&f=<fmt>
//
//   GET /api/read-token?lib=hindawi&id=13028368&f=epub
//     -> 200 { ok: true, token: "v1....", exp: ..., ttl: 3600,
//              url: "/read?lib=hindawi&id=13028368&f=epub&rtok=v1...." }
//
// The token opens ONE book in the plain-HTML reader (/read) for one
// hour. It is the same HMAC scheme as the download tokens
// (functions/api/dl-token.js makeReaderToken), plus the "k":"read"
// purpose field — the download proxy rejects it, so it can never
// download anything. Reading is free and unlimited: minting takes
// no KV counter and burns no download quota. The only gates are
// the owner-hide denylist (Workstream 2b — a hidden book gets no
// reader token either), the Drive visibility gate (WAVE 7
// follow-up A4 — a private/pending Drive library's book gets a
// reader token only for its submitter, pending: + the owner;
// 403 "private_library") and the signing key being configured.
// A flag never gates a reader token (flag policy 2026-12-01:
// the 🚩 badge is not a delivery gate). No KV binding -> the
// hide check passes open (same posture as the reader itself)
// and the token is still minted.
//
// PERSONAL BOOKS (2026-11-16): `fp` + `t` (title) prove the book
// is the caller's own upload — verified server-side against the
// private feed (isPersonalBook). Own books get a token carrying
// "o":1, which /read uses for renewal without any flag re-check
// (there is no flag check at all — flag policy 2026-12-01). The
// hide gate still applies to own books (hide is the owner's
// explicit removal — it wins). RENEWAL: `rtok` (a currently valid
// reader token for the same book) renews it — an own token renews
// as own; a library token renews through the normal hide gate.
// The renewal is what keeps reading going past the 1-hour token
// life: /read's client script fetches this endpoint before the
// token expires.
//
// Env (same as dl-token.js):
//   PROXY_SIGNING_KEY (required) — the shared HMAC secret.
// KV binding (optional):
//   RLIBOOK_KV — hidden keys `hidden:<handle>:<post_id>` (owner
//                /hide only).
//
// Free-tier friendly: 1 KV get (hide check, Telegram books only),
// no writes, one HMAC.

import {
  parseBookParams,
  OPDS_LIBS,
  isHiddenBook,
  isPersonalBook,
  makeReaderToken,
  verifyReaderToken,
  readerTokenOwn,
  READER_TOKEN_TTL_SECONDS,
  viewerTgIdFromFp,
  driveBookLibrary,
  driveLibraryAllows,
  dlProxyParams,
} from "./dl-token.js";

function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "GET") {
    return json(405, { ok: false, error: "method_not_allowed" });
  }
  const url = new URL(request.url);
  const params = await dlProxyParams(env, url.searchParams);
  if (!params) return json(404, { ok: false, error: "expired" });
  const book = parseBookParams(params, { defaultFormat: "epub" });
  if (!book.ok) {
    return json(400, { ok: false, error: book.error });
  }
  const signingKey = (env.PROXY_SIGNING_KEY || "").trim();
  if (!signingKey) {
    return json(503, { ok: false, error: "not_configured" });
  }
  // Personal book? `fp` + `t` verified server-side against the
  // private feed. There is no flag gate to skip (flag policy
  // 2026-12-01); the hide gate below still applies to own books.
  // Renewal? A valid `rtok` for the same book renews it — an own
  // token renews as own, a library token goes through the normal
  // gates. Either proof suffices; both are server-verified, never
  // trusted from the claim alone.
  const fp = (params.get("fp") || "").trim();
  const title = (params.get("t") || "").trim();
  const rtok = (params.get("rtok") || "").trim();
  let own = false;
  if (book.kind === "tg") {
    if (fp && title && (await isPersonalBook(env, fp, title))) own = true;
    if (!own && rtok && (await verifyReaderToken(signingKey, rtok, book))
      && (await readerTokenOwn(signingKey, rtok))) own = true;
  }
  // No flag gate here (flag policy 2026-12-01): a flagged book
  // (Telegram `flag:<handle>:<post>` or Drive `flag:drive:<id>`)
  // gets a reader token like any other book — the flag is a 🚩
  // badge only.
  // Owner-hide (Workstream 2b): a hidden book gets no reader token
  // either. Same fail-closed shape as the old flag check. This applies
  // even to own books: hide is the owner's explicit removal of the
  // catalog entry, and it wins (the private copy is still the
  // owner's file on their Drive — the catalog reader path is what
  // is closed).
  if (book.kind === "tg" && (await isHiddenBook(env, book.handle, book.postId))) {
    return json(403, { ok: false, error: "hidden" });
  }
  // Drive visibility gate (WAVE 7 follow-up A4 — the mint-side
  // counterpart of the serve-side gate in read.js). A reader token
  // for a private Drive book lets /read serve the chapter — the
  // serve-side gate there runs AFTER the token check, so an
  // already-minted token is the only thing standing between a
  // non-submitter and the chapter, and the /read gate itself does
  // refuse them — but minting the token at all also hands out a
  // fresh-renewal path, so the mint refuses first, same rule
  // (driveBookLibrary + driveLibraryAllows, shared from
  // dl-token.js), same 403 "private_library", before any token is
  // made. The viewer id comes from this file's `fp` (the catalog
  // fingerprint, via viewerTgIdFromFp); no fingerprint means no
  // identity and a private book is refused. Public / legacy (no
  // registry row) / unindexed file ids mint unchanged (fail open,
  // per driveLibraryAllows). `own` is Telegram-only here (never
  // true for OPDS books), so the gate is unconditional for
  // drive-kind libs; a private book's renewal hits this one.
  if (!own && book.kind === "opds" && OPDS_LIBS[book.lib] && OPDS_LIBS[book.lib].kind === "drive") {
    const viewerTgId = await viewerTgIdFromFp(env, fp);
    const ownerRaw = Number((env.RLIBOOK_OWNER_ID || env.OWNER_TG_ID) || 0);
    const ownerTgId = Number.isSafeInteger(ownerRaw) && ownerRaw > 0 ? ownerRaw : 0;
    const libInfo = await driveBookLibrary(env.TG_D1, book.id);
    if (!driveLibraryAllows(libInfo, viewerTgId, ownerTgId)) {
      return json(403, { ok: false, error: "private_library" });
    }
  }
  const handle = book.kind === "tg" ? book.handle : book.lib;
  const postId = book.kind === "tg" ? book.postId : book.id;
  const now = Math.floor(Date.now() / 1000);
  const token = await makeReaderToken(signingKey, handle, postId, book.fmt,
    READER_TOKEN_TTL_SECONDS, now, own);
  const query = book.kind === "tg"
    ? "lib=tg&h=" + encodeURIComponent(handle) + "&p=" + postId
    : "lib=" + encodeURIComponent(book.lib) + "&id=" + encodeURIComponent(book.id);
  return json(200, {
    ok: true,
    token,
    exp: now + READER_TOKEN_TTL_SECONDS,
    ttl: READER_TOKEN_TTL_SECONDS,
    url: "/read?" + query + "&f=" + book.fmt + "&rtok=" + encodeURIComponent(token),
  });
}
