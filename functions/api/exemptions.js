// Cloudflare Pages Function helper: per-user exemptions from the daily
// download cap (item 1c, site side).
//
// Standalone and import-free on purpose: dl-token.js imports THIS file, so
// importing anything back out of dl-token.js (or the TS module the bot repo
// keeps at src/exemptions.ts) would close a cycle. The matching rules are a
// deliberate copy of that TS module — isActiveAt, isExemptNow,
// isExemptForService, loadExemptions — so one KV entry behaves identically
// on both sides.
//
// Storage: one KV key "exemptions" holding a JSON array, newest first (the
// bot's addExemption writes it). This module only reads it.
//
// An exemption opens no path the owner exemption does not already open: the
// caller checks it next to ownerMint, AFTER the hidden and private-library
// gates, so an exempt user still cannot mint a hidden or private book.

const EXEMPTIONS_KEY = "exemptions";
const FP_RE = /^[A-Za-z0-9_-]{22}$/;

/**
 * Read the stored list. A missing key, corrupt JSON, a non-array payload and
 * a KV read failure all yield [] — an unreadable store exempts nobody.
 * Entries that are not objects with a non-empty string id and a finite
 * numeric tgId are dropped here, so every matcher below can trust the shape.
 */
export async function loadExemptions(kv) {
  let raw;
  try {
    raw = await kv.get(EXEMPTIONS_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry) => {
    if (!entry || typeof entry !== "object") return false;
    return typeof entry.id === "string" && entry.id.length > 0
      && typeof entry.tgId === "number" && Number.isFinite(entry.tgId);
  });
}

/**
 * Active *now*. `until` null/undefined means permanent; an unparseable date
 * reads as expired, because a broken date must never grant.
 */
function isActiveAt(ex, nowMs) {
  if (!ex || ex.active !== true) return false;
  if (ex.until === null || ex.until === undefined) return true;
  if (typeof ex.until !== "string") return false;
  const untilMs = Date.parse(ex.until);
  if (!Number.isFinite(untilMs)) return false;
  return untilMs > nowMs;
}

/** Pure. Active, unexpired, and the scope names this service. */
export function isExemptNow(ex, service, nowMs) {
  if (!isActiveAt(ex, nowMs)) return false;
  if (ex.scope === "all") return true;
  return Array.isArray(ex.scope) && ex.scope.includes(service);
}

/** Pure. True when any entry for this Telegram id is exempt for the service. */
export function isExemptForService(list, tgId, service, nowMs) {
  return list.some((ex) => ex && ex.tgId === tgId && isExemptNow(ex, service, nowMs));
}

/**
 * Fingerprint -> Telegram id. Mirrors viewerTgIdFromFp in dl-token.js and
 * verifyFingerprint in drive-libraries.js: a 22-char fingerprint, KV
 * `fp:<fp>` -> { tg_id }, and anything missing, malformed or erroring is
 * null (unknown viewer), never a throw. Copied rather than imported because
 * dl-token.js imports this file.
 */
async function viewerTgIdFromFp(env, fp) {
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

/**
 * The gate dl-token.js calls: does the fingerprint behind this request hold a
 * live exemption for `service`? False for no KV binding, an unknown or
 * malformed fingerprint, a missing/corrupt exemptions blob, and any expired
 * or revoked grant. Never throws — a broken identity reads as "not exempt",
 * which is the same "not the owner" answer the owner check gives it.
 *
 * The fingerprint is resolved before the list is loaded, so an unknown fp
 * costs one KV get, not two.
 */
export async function isExemptFingerprint(env, fp, service, nowMs = Date.now()) {
  if (!env || !env.RLIBOOK_KV) return false;
  const tgId = await viewerTgIdFromFp(env, fp);
  if (tgId === null) return false;
  const list = await loadExemptions(env.RLIBOOK_KV);
  return isExemptForService(list, tgId, service, nowMs);
}
