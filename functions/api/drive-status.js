// Cloudflare Pages Function: one Drive library's D1 status (§24, 2026-12-06).
// Route: GET /api/drive-status?folder_id=...[&fp=...]
//
//   GET /api/drive-status?folder_id=<folderId>&fp=<fingerprint>
//     -> 200 { ok: true, found: true, title, visibility, status,
//              count, requested_at, added_at }
//     -> 200 { ok: true, found: false } — no D1 row for the folder.
//     -> 401 { ok: false, error: "unauthorized" } — no/invalid fp.
//     -> 404 { ok: false, error: "not_found" } — the row exists but
//        the caller is neither its submitter nor the owner (same
//        shape as "no row", so a stranger cannot probe for folders).
//
// WHY THIS EXISTS: /api/drive-libraries deliberately never lists
// `removed` rows — not even to their own submitter (a removed
// library must not keep appearing while its books stay hidden).
// The bot therefore cannot tell "never added" from "added before
// and removed" through that endpoint — and the re-add of a removed
// folder produced a blank 0-book entry instead of the library's
// real status. This endpoint answers that one question, to the
// submitter (or the owner) only. The bot calls it best-effort in
// handleAddDriveLibrary: a null/error answer falls back to the
// old submissions-log check, so an outage never blocks an add.
//
// Auth: the fingerprint (?fp=, else the rlb_fp cookie — same
// fallback as drive-libraries.js) is verified against KV
// (fp:<token> -> { tg_id }); the D1 row's submitter_tg_id must
// match, or the viewer must be the owner (RLIBOOK_OWNER_ID).
// No bot key needed: the fingerprint IS the identity, and the
// answer is only ever the caller's own library.
//
// Data: D1 `drive_libraries` (registry) + a COUNT(*) on `books`
// for the folder. One SELECT + one COUNT per request — far inside
// the free-tier D1 read budget.
//
// Env (Pages dashboard -> Settings -> Functions):
//   D1 binding  TG_D1       (required).
//   KV binding  RLIBOOK_KV  (required — fingerprint verification).
//   RLIBOOK_OWNER_ID (var, optional) — the owner's Telegram id.

import { parseCookies, COOKIE_NAME } from "./identify.js";

const FP_RE = /^[A-Za-z0-9_-]{22}$/;
const FOLDER_RE = /^[A-Za-z0-9_-]{10,64}$/;

// rlb_fp cookie -> fingerprint token ("" when absent/malformed).
function cookieFp(request) {
  try {
    return (parseCookies(request.headers.get("Cookie") || "")[COOKIE_NAME] || "").trim();
  } catch (e) {
    return "";
  }
}

async function verifyFingerprint(env, fp) {
  if (!FP_RE.test(fp || "")) return null;
  const kv = env && env.RLIBOOK_KV;
  if (!kv || typeof kv.get !== "function") return null;
  try {
    const raw = await kv.get("fp:" + fp);
    if (!raw) return null;
    const v = JSON.parse(raw);
    const id = v && Number(v.tg_id);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch (e) {
    return null;
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "GET") {
    return new Response(JSON.stringify({ ok: false, error: "method not allowed" }), {
      status: 405,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }
  const url = new URL(request.url);
  const json = (obj, status = 200) =>
    new Response(JSON.stringify(obj), {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    });

  const folderId = (url.searchParams.get("folder_id") || "").trim();
  if (!FOLDER_RE.test(folderId)) {
    return json({ ok: false, error: "bad_folder_id" }, 400);
  }
  const viewerTgId = await verifyFingerprint(
    env,
    (url.searchParams.get("fp") || "").trim() || cookieFp(request),
  );
  if (!viewerTgId) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }
  const ownerRaw = Number((env && (env.RLIBOOK_OWNER_ID || env.OWNER_TG_ID)) || 0);
  const ownerTgId = Number.isSafeInteger(ownerRaw) && ownerRaw > 0 ? ownerRaw : 0;
  const isOwner = ownerTgId !== 0 && viewerTgId === ownerTgId;

  const db = env && env.TG_D1;
  if (!db) {
    return json({ ok: false, error: "search unavailable (TG_D1 not bound)" }, 503);
  }
  let row;
  try {
    row = await db
      .prepare(
        "SELECT folder_id, title, added_at, status, submitter_tg_id, visibility, requested_at"
        + " FROM drive_libraries WHERE folder_id = ?",
      )
      .bind(folderId)
      .first();
  } catch (e) {
    return json({ ok: true, found: false, registry: false });
  }
  if (!row) return json({ ok: true, found: false });
  const submitter = Number(row.submitter_tg_id) || 0;
  if (!isOwner && submitter !== viewerTgId) {
    // Someone else's library — same answer as "no row".
    return json({ ok: false, error: "not_found" }, 404);
  }
  let count = 0;
  try {
    const c = await db
      .prepare("SELECT COUNT(*) AS n FROM books WHERE source = ?")
      .bind("drive:" + folderId)
      .first();
    count = c ? Number(c.n) || 0 : 0;
  } catch (e) {
    count = 0;
  }
  return json({
    ok: true,
    found: true,
    title: row.title || folderId,
    visibility: String(row.visibility || "private"),
    status: String(row.status || "active"),
    count,
    requested_at: row.requested_at || null,
    added_at: row.added_at || null,
  });
}
