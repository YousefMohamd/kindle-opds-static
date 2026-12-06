// Cloudflare Pages Function: Drive attach-to-collection (RliBook,
// bot v4.8.99 fixB §12b — owner attaches a Drive library to an
// existing public collection).
// Route: POST /api/drive-attach
//
//   POST /api/drive-attach  { folder_id, collection, fp }
//     -> 200 { ok: true, applied: true, collection, visibility,
//              d1_collection: true }
//                                                   — the attach is
//                                                      recorded in D1
//                                                      (`drive_libraries.collection`)
//                                                      and in KV.
//     -> 200 { ok: true, applied: true, already: true, collection,
//              visibility, d1_collection: true|false }
//                                                   — the library was
//                                                      already attached
//                                                      to this collection
//                                                      (idempotent for
//                                                      KV; the D1 UPDATE
//                                                      still runs, so a
//                                                      re-attach after
//                                                      the column lands
//                                                      backfills D1).
//     -> 200 { ok: true, applied: true, collection, visibility,
//              d1_collection: false }
//                                                   — recorded in KV
//                                                      only: live D1 has
//                                                      no `collection`
//                                                      column yet (see
//                                                      SCHEMA GAP below),
//                                                      so the D1 UPDATE
//                                                      was skipped. KV is
//                                                      the source of truth
//                                                      until the column
//                                                      lands.
//     -> 200 { ok: true, applied: false, reason: "unexpected_visibility" }
//                                                   — the row is removed
//                                                      / unavailable: an
//                                                      attach is meaningless.
//     -> 404 { ok: false, error: "library not found" }
//                                                   — no D1 row yet: the
//                                                      library is not
//                                                      indexed. The bot
//                                                      keeps the KV record
//                                                      (`drive_attach`);
//                                                      the sweep indexes
//                                                      the folder, and the
//                                                      owner re-attaches
//                                                      (or the sweep
//                                                      backstop applies
//                                                      the KV map).
//
// Why this endpoint exists: the bot's drive:attach: handler writes
// the attach to the KV map `drive_attach` (folderId -> collection
// slug) at once, and POSTs here best-effort so D1 — the source of
// truth every surface reads — records it too. Attach alone NEVER
// publishes a library: the row keeps its visibility (private /
// pending_public / public) and the library stays private until it
// is published (via /api/drive-publish or the monitor approve).
//
// Auth (fail closed, no new secret): same as /api/drive-pubreq —
// the caller presents the tg-search shared secret `TG_SEARCH_BOT_KEY`
// as header `x-rlibook-bot-key`, then the caller is verified by
// fingerprint against the shared KV (fp:<token> -> { tg_id }), and
// D1 ownership is checked: only the library's submitter (or the
// owner) may attach it. The bot calls this only for the owner.
//
// SCHEMA GAP (live D1, verified 2026-12-06): `drive_libraries`
// has NO `collection` column. Full table (telegram/tbi/
// drive_registry.py SCHEMA_SQL + MIGRATION_COLUMNS):
//   folder_id, title, added_by, added_at, status,
//   submitter_tg_id, visibility, requested_at, reviewed_at,
//   unavailable_since.
// Valid visibilities (VISIBILITIES): public, private,
// pending_public, removed, unavailable. There is no D1 mapping
// from collection slug to folder anywhere else in the repo either
// (khazendar / sahwa / electronic / hindawi are static OPDS
// directories built offline by the indexer). So this endpoint
// persists the attach in TWO places:
//   1. KV `drive_attach` — the SAME single JSON map the bot reads
//      and writes (store.ts getDriveAttaches/setDriveAttach:
//      { folderId: collectionSlug }). This is the durable record
//      today and the value the bot's detail view shows.
//   2. D1 `drive_libraries.collection` — best-effort, forward-
//      compatible: the UPDATE is attempted, and a "no such column"
//      failure is swallowed (d1_collection: false in the reply)
//      so the endpoint works before AND after the migration. Any
//      other D1 failure is a 503.
// The coordinator still has to land the column (one statement,
// same mechanism as the 2026-12-01 unavailable_since column):
//   ALTER TABLE drive_libraries ADD COLUMN collection TEXT;
// and add ("collection", "TEXT") to MIGRATION_COLUMNS in
// telegram/tbi/drive_registry.py so fresh databases get it. Until
// then the endpoint is KV-truthful and D1-degraded, by design.
//
// Data: D1 `drive_libraries` (registry) + KV `drive_attach` map.
// One SELECT + at most one D1 UPDATE + one KV read + one KV write
// per request — far inside the free-tier budgets.
//
// Env (Pages dashboard -> Settings -> Functions):
//   D1 binding  TG_D1            (required)
//   KV binding  RLIBOOK_KV       (required — fingerprint verification
//                                  + the drive_attach map)
//   TG_SEARCH_BOT_KEY (secret, required — same value as the bot's)
//   RLIBOOK_OWNER_ID (var, optional — the owner's Telegram id)

const FP_RE = /^[A-Za-z0-9_-]{22}$/;
const FOLDER_RE = /^[A-Za-z0-9_-]{10,64}$/;

// Public collections a Drive library can attach to (fixB §12b —
// mirror of PUBLIC_COLLECTIONS in the bot's src/search.ts, same
// names as kindle.ts LIBRARIES).
const PUBLIC_COLLECTIONS = new Set(["khazendar", "electronic", "sahwa", "hindawi"]);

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

// Read the shared drive_attach map ({ folderId: collectionSlug }).
// Never throws: a missing/corrupt map reads as empty.
async function readAttachMap(kv) {
  try {
    const raw = await kv.get("drive_attach");
    if (!raw) return {};
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch (e) {
    return {};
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
  const collection = String((body && body.collection) || "").trim().toLowerCase();
  if (!PUBLIC_COLLECTIONS.has(collection)) {
    return json({ ok: false, error: "bad collection" }, 400);
  }
  const tgId = await verifyFingerprint(env, String((body && body.fp) || "").trim());
  if (!tgId) {
    return json({ ok: false, error: "unknown fingerprint" }, 401);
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
    // Not indexed yet — there is no D1 row to attach. The bot
    // keeps the KV record; the sweep indexes the folder, and the
    // attach is re-applied then (or by the owner re-attaching).
    // A 404 (not the siblings' 200/not_indexed) because the bot's
    // requestDriveAttach treats any non-OK reply as "KV stays the
    // record" — and a missing row here is a caller error, not a
    // state the endpoint applied.
    return json({ ok: false, error: "library not found" }, 404);
  }
  const ownerRaw = Number((env && (env.RLIBOOK_OWNER_ID || env.OWNER_TG_ID)) || 0);
  const ownerTgId = Number.isSafeInteger(ownerRaw) && ownerRaw > 0 ? ownerRaw : 0;
  const submitter = Number(row.submitter_tg_id) || 0;
  const isOwner = !!(ownerTgId && tgId === ownerTgId);
  if (tgId !== submitter && !isOwner) {
    return json({ ok: false, error: "not your library" }, 403);
  }
  const visibility = String(row.visibility || "public").toLowerCase();
  if (visibility === "removed" || visibility === "unavailable") {
    return json({ ok: true, applied: false, reason: "unexpected_visibility" });
  }

  const kv = env && env.RLIBOOK_KV;
  if (!kv || typeof kv.get !== "function" || typeof kv.put !== "function") {
    return json({ ok: false, error: "attach store unavailable" }, 503);
  }
  const attachMap = await readAttachMap(kv);
  // Idempotent for the KV map, but NOT an early return: the D1
  // UPDATE below still runs, so a re-attach after the `collection`
  // column lands backfills D1 from an attach recorded while KV was
  // the only record.
  const already = attachMap[folderId] === collection;

  // D1 first (best-effort, forward-compatible): a missing
  // `collection` column is the expected pre-migration state —
  // swallow it and let KV carry the attach. Any other D1 failure
  // aborts before KV is touched.
  let d1Collection = false;
  try {
    const res = await db
      .prepare("UPDATE drive_libraries SET collection = ? WHERE folder_id = ?")
      .bind(collection, folderId)
      .run();
    const changed = res && res.meta && typeof res.meta.changes === "number" ? res.meta.changes : 1;
    d1Collection = changed > 0;
    if (!d1Collection) {
      // Row vanished between the SELECT and the UPDATE: re-read.
      const cur = await db
        .prepare("SELECT folder_id FROM drive_libraries WHERE folder_id = ?")
        .bind(folderId)
        .first();
      if (!cur) return json({ ok: false, error: "library not found" }, 404);
    }
  } catch (e) {
    const msg = String((e && e.message) || e || "");
    if (!/no such column/i.test(msg)) {
      return json({ ok: false, error: "update failed" }, 503);
    }
    // Pre-migration D1: no `collection` column yet. KV below is
    // the record; d1_collection stays false in the reply.
    d1Collection = false;
  }

  // KV is the source of truth until the D1 column lands: the same
  // single `drive_attach` map the bot reads/writes.
  try {
    attachMap[folderId] = collection;
    await kv.put("drive_attach", JSON.stringify(attachMap));
  } catch (e) {
    return json({ ok: false, error: "update failed" }, 503);
  }
  // Attach never changes visibility — the library stays private
  // until published. The reply carries the (unchanged) visibility
  // so the caller can see that.
  return json({ ok: true, applied: true, ...(already ? { already: true } : {}),
    collection, visibility, d1_collection: d1Collection });
}
