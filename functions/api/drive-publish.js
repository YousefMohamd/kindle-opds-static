// Cloudflare Pages Function: Drive direct publish (RliBook,
// bot v4.8.99 fixB §12i — owner publishes a library directly).
// Route: POST /api/drive-publish
//
//   POST /api/drive-publish  { folder_id, fp }
//     -> 200 { ok: true, applied: true }            — D1 visibility is now 'public'
//     -> 200 { ok: true, applied: true, already: true }
//                                                   — it was already public (idempotent)
//     -> 200 { ok: true, applied: false, reason: "unexpected_visibility" }
//                                                   — the row is removed /
//                                                      unavailable: publishing
//                                                      it is meaningless.
//     -> 404 { ok: false, error: "library not found" }
//                                                   — no D1 row yet: the
//                                                      library is not
//                                                      indexed. The bot
//                                                      keeps the KV-log
//                                                      record; the sweep
//                                                      backstops the publish
//                                                      once the folder is
//                                                      indexed.
//
// Why this endpoint exists: the owner's monitor approve (/admin)
// used to be the only path that made a library public. The bot's
// drive:approve: handler now publishes directly (private /
// pending_public -> public) with no monitor round-trip — the owner
// IS the reviewer — and POSTs here best-effort so D1, the source of
// truth every surface reads (website search, OPDS, the libraries
// page, the mint/send gates), flips at once. The KV log + the
// 2-hourly drive sweep backstop remain the durable record.
//
// Auth (fail closed, no new secret): same as /api/drive-pubreq —
// the caller presents the tg-search shared secret `TG_SEARCH_BOT_KEY`
// as header `x-rlibook-bot-key`, then the caller is verified by
// fingerprint against the shared KV (fp:<token> -> { tg_id }).
// Ownership is OWNER ONLY: the fingerprint must resolve to
// RLIBOOK_OWNER_ID. The submitter may NOT publish their own
// library directly — their path is still /api/drive-pubreq
// (private -> pending_public) + the monitor approve. A non-owner
// fingerprint is a 403; an unconfigured owner id is a 503 (fail
// closed: with no owner configured, nobody can publish).
//
// NOTE on already-public: unlike /api/drive-pubreq (which reports
// already-public as applied:false + reason "already_public"), this
// endpoint reports it as applied:true + already:true — publishing
// an already-public library IS the desired end state, and the
// bot's requestDrivePublish only checks that `applied` is a
// boolean on a 200/ok:true reply.
//
// Data: D1 `drive_libraries` (registry). One SELECT + at most one
// UPDATE per request — no search, no counts, far inside the free
// D1 read budget. Valid visibilities (telegram/tbi/
// drive_registry.py VISIBILITIES): public, private,
// pending_public, removed, unavailable.
//
// Env (Pages dashboard -> Settings -> Functions):
//   D1 binding  TG_D1            (required)
//   KV binding  RLIBOOK_KV       (required — fingerprint verification)
//   TG_SEARCH_BOT_KEY (secret, required — same value as the bot's)
//   RLIBOOK_OWNER_ID (var, required for this endpoint — the owner's
//                     Telegram id)

const FP_RE = /^[A-Za-z0-9_-]{22}$/;
const FOLDER_RE = /^[A-Za-z0-9_-]{10,64}$/;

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
  const json = (obj, status = 200) =>
    new Response(JSON.stringify(obj), {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    });

  if (request.method !== "POST") {
    return json({ ok: false, error: "method not allowed" }, 405);
  }

  const db = env && env.TG_D1;
  if (!db) {
    return json({ ok: false, error: "search unavailable (TG_D1 not bound)" }, 503);
  }
  // Fail closed: without the shared bot secret configured on this
  // side, no caller can be authenticated — refuse, never accept.
  const wantKey = ((env && env.TG_SEARCH_BOT_KEY) || "").trim();
  if (!wantKey) {
    return json({ ok: false, error: "bot auth not configured" }, 503);
  }
  const gotKey = (request.headers.get("x-rlibook-bot-key") || "").trim();
  if (gotKey !== wantKey) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ ok: false, error: "bad json" }, 400);
  }
  const folderId = String((body && body.folder_id) || "").trim();
  if (!FOLDER_RE.test(folderId)) {
    return json({ ok: false, error: "bad folder_id" }, 400);
  }
  const tgId = await verifyFingerprint(env, String((body && body.fp) || "").trim());
  if (!tgId) {
    return json({ ok: false, error: "unknown fingerprint" }, 401);
  }
  // Owner ONLY. No owner configured -> nobody can publish (503,
  // never an open door, never a silent 403 the owner must debug).
  const ownerRaw = Number((env && (env.RLIBOOK_OWNER_ID || env.OWNER_TG_ID)) || 0);
  const ownerTgId = Number.isSafeInteger(ownerRaw) && ownerRaw > 0 ? ownerRaw : 0;
  if (!ownerTgId) {
    return json({ ok: false, error: "owner not configured" }, 503);
  }
  if (tgId !== ownerTgId) {
    return json({ ok: false, error: "owner only" }, 403);
  }

  let row;
  try {
    row = await db
      .prepare("SELECT folder_id, visibility, submitter_tg_id FROM drive_libraries WHERE folder_id = ?")
      .bind(folderId)
      .first();
  } catch (e) {
    return json({ ok: false, error: "registry unavailable" }, 503);
  }
  if (!row) {
    // Not indexed yet — nothing to publish. The bot keeps the
    // KV-log record and the sweep backstops the publish once the
    // folder is indexed. A 404 (not the siblings' 200/not_indexed)
    // because the bot's requestDrivePublish treats any non-OK reply
    // as "KV stays the record" — and a missing row here is a caller
    // error, not a state the endpoint applied.
    return json({ ok: false, error: "library not found" }, 404);
  }
  const visibility = String(row.visibility || "public").toLowerCase();
  if (visibility === "public") {
    return json({ ok: true, applied: true, already: true });
  }
  if (visibility !== "private" && visibility !== "pending_public") {
    return json({ ok: true, applied: false, reason: "unexpected_visibility" });
  }
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  try {
    // Guard the UPDATE with the expected live visibilities so a
    // concurrent remove cannot be overwritten back to public. A
    // concurrent monitor approve (pending_public -> public) still
    // matches the guard and publishes anyway — the intent is the
    // same either way.
    const res = await db
      .prepare(
        "UPDATE drive_libraries SET visibility = 'public', reviewed_at = ?" +
          " WHERE folder_id = ? AND visibility IN ('private', 'pending_public')",
      )
      .bind(now, folderId)
      .run();
    const changed = res && res.meta && typeof res.meta.changes === "number" ? res.meta.changes : 1;
    if (changed === 0) {
      // Lost a race (removed / approved between the SELECT and the
      // UPDATE): re-read and report the true state.
      const cur = await db
        .prepare("SELECT visibility FROM drive_libraries WHERE folder_id = ?")
        .bind(folderId)
        .first();
      const curVis = cur ? String(cur.visibility || "").toLowerCase() : "";
      if (curVis === "public") return json({ ok: true, applied: true, already: true });
      if (curVis === "private" || curVis === "pending_public") {
        return json({ ok: false, error: "concurrent update" }, 409);
      }
      return json({ ok: true, applied: false, reason: "unexpected_visibility" });
    }
  } catch (e) {
    return json({ ok: false, error: "update failed" }, 503);
  }
  return json({ ok: true, applied: true });
}
