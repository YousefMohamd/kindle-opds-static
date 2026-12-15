// Cloudflare Pages Function helper: download-path protection
// (RliBook, website phase 2026-12-15). Download became visible to
// everyone (desktop + mobile, no UA gate), so the mint/stream path
// gets a minimum abuse floor BEFORE that publish:
//
//   * Kill switch — env DOWNLOAD_KILL_SWITCH="1" OR KV key
//     `dl:kill` present -> every mint/stream refused 503
//     "downloads_paused". One KV put stops downloads in seconds
//     without a deploy; deleting the key resumes. Email/reader
//     paths are untouched (they do not call this guard).
//   * Per-IP rate — KV minute bucket `dlr:<ip>:<yyyymmddhhmm>`,
//     default 10/min (env DL_RATE_PER_MIN), shared by mint
//     (/api/dl-token + /kindle/get via mintTokenForBook) and the
//     KOReader stream (/api/opds-dl). On top of the existing
//     5/day per-IP + per-fingerprint mint caps and the proxy's own
//     30/min per-IP limit. Bot service-key mints skip the rate
//     (one shared egress IP) but still count to the global quota.
//   * Global daily quota — KV `dlg:<yyyy-mm-dd>`, default
//     2000/day (env DL_GLOBAL_DAILY): a hard ceiling on proxy
//     load whatever the source mix. Owner mints are counted but
//     never refused by it.
//   * Concurrency — KV counter `dlc:cur:<yyyymmddhh>` around the
//     opds-dl proxy stream, default 8 (env DL_MAX_CONCURRENT).
//     Decremented when the stream ends; the hourly key bounds any
//     leak from a dead isolate to <1h. Counters are D1-atomic when TG_D1 is bound (conditional
//     UPSERT, 2026-12-15); KV read-modify-write is only the
//     fallback when D1 is absent/erroring.
//
// Turnstile decision (2026-12-15): NOT enforced on the download
// path. The mint is server-side from /kindle/get (Kindle browser
// has no JS challenge), and KOReader (/api/opds-dl) cannot solve
// one at all — enforcing it would break exactly the e-reader
// users the path exists for. Rate + quota + kill switch are the
// substitute; Turnstile stays on reading-sync where a real
// browser is guaranteed.
//
// Fail-open on KV errors (except the kill switch env var, which
// needs no KV): a KV hiccup must never lock out legitimate
// readers; abuse in that state stays bounded by token TTL and
// the proxy's own limits. No KV binding -> only the env kill
// switch applies.

export const DL_RATE_PER_MIN_DEFAULT = 10;
export const DL_GLOBAL_DAILY_DEFAULT = 2000;
export const DL_MAX_CONCURRENT_DEFAULT = 8;

function envInt(env, name, dflt) {
  const n = Number((env && env[name]) || "");
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : dflt;
}

export function sanitizeIp(ip) {
  return (ip || "unknown").trim().slice(0, 64).replace(/[^A-Za-z0-9.:-]/g, "_");
}

function minuteStamp(d = new Date()) {
  return d.toISOString().slice(0, 16).replace(/[-:T]/g, "");
}
function hourStamp(d = new Date()) {
  return d.toISOString().slice(0, 13).replace(/[-:T]/g, "");
}
function dayStamp(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

async function takeKv(kv, key, limit, ttl) {
  let cur = Number((await kv.get(key)) || "0");
  if (!Number.isFinite(cur) || cur < 0) cur = 0;
  if (cur >= limit) return false;
  await kv.put(key, String(cur + 1), { expirationTtl: ttl });
  return true;
}

// Atomic counters (2026-12-15, proxy-hardening): KV get->put is a
// read-modify-write race — under full concurrency every racer reads
// the same value and the 10/min, 2000/day and 8-stream caps all
// leak. D1 (TG_D1, already bound for the catalog) is SQLite: one
// conditional UPSERT increments only while n < limit, atomically,
// and RETURNING tells us whether the slot was taken. No new
// binding, no Durable Object, no dashboard step: the table is
// created lazily (additive, IF NOT EXISTS) on first use. ANY D1
// failure returns null and the caller falls back to the KV path,
// so a D1 hiccup degrades to yesterday's behaviour, never to a
// lockout. Write volume is bounded by the caps themselves
// (<=2000 mints/day x a few counters << D1 free write quota).
const tableReady = new WeakMap();
function ensureCounterTable(db) {
  let p = tableReady.get(db);
  if (!p) {
    p = db.prepare(
      "CREATE TABLE IF NOT EXISTS dl_counters (" +
      "k TEXT PRIMARY KEY, n INTEGER NOT NULL, exp INTEGER NOT NULL)",
    ).run().then(() => true, () => { tableReady.delete(db); return false; });
    tableReady.set(db, p);
  }
  return p;
}

/** Atomic take: true = slot taken, false = at limit, null = no
 *  atomic backend (no D1 / D1 error) — caller falls back to KV. */
export async function atomicTake(env, key, limit, ttlSeconds) {
  const db = env && env.TG_D1;
  if (!db || typeof db.prepare !== "function") return null;
  try {
    if (!(await ensureCounterTable(db))) return null;
    const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
    const row = await db.prepare(
      "INSERT INTO dl_counters (k, n, exp) VALUES (?, 1, ?) " +
      "ON CONFLICT(k) DO UPDATE SET n = n + 1, exp = excluded.exp " +
      "WHERE dl_counters.n < ? RETURNING n",
    ).bind(key, exp, limit).first();
    // Opportunistic cleanup of expired counter rows (~1/64 calls).
    if (Math.random() < 1 / 64) {
      try {
        await db.prepare("DELETE FROM dl_counters WHERE exp < ?")
          .bind(Math.floor(Date.now() / 1000)).run();
      } catch { /* cleanup is best-effort */ }
    }
    return row !== null && row !== undefined;
  } catch {
    return null;
  }
}

/** Atomic refund (concurrency release / mint-cap rollback).
 *  Returns true when D1 handled it, false otherwise. */
export async function atomicRefund(env, key) {
  const db = env && env.TG_D1;
  if (!db || typeof db.prepare !== "function") return false;
  try {
    if (!(await ensureCounterTable(db))) return false;
    await db.prepare(
      "UPDATE dl_counters SET n = MAX(n - 1, 0) WHERE k = ?",
    ).bind(key).run();
    return true;
  } catch {
    return false;
  }
}

/** Take one slot: D1 atomic first, KV race as fallback, fail-open
 *  when neither backend exists (unchanged posture). */
async function take(env, key, limit, ttl) {
  return (await takeWithBackend(env, key, limit, ttl)).ok;
}

/** Like take(), but reports which backend holds the count so a
 *  release refunds the SAME backend (a D1 refund for a KV-taken
 *  slot would steal another stream's count). */
async function takeWithBackend(env, key, limit, ttl) {
  const atomic = await atomicTake(env, key, limit, ttl);
  if (atomic !== null) return { ok: atomic, backend: "d1" };
  const kv = env && env.RLIBOOK_KV;
  if (!kv) return { ok: true, backend: "none" };
  return { ok: await takeKv(kv, key, limit, ttl), backend: "kv" };
}

/** Kill switch: env var (no KV needed) or KV `dl:kill`. */
export async function downloadsKilled(env) {
  if (String((env && env.DOWNLOAD_KILL_SWITCH) || "").trim() === "1") return true;
  const kv = env && env.RLIBOOK_KV;
  if (!kv) return false;
  try {
    const v = await kv.get("dl:kill");
    return v !== null && v !== undefined;
  } catch {
    return false; // fail open: KV outage != pause downloads
  }
}

/** Per-IP minute rate. Returns true when allowed. */
export async function takeIpRate(env, ip) {
  try {
    const limit = envInt(env, "DL_RATE_PER_MIN", DL_RATE_PER_MIN_DEFAULT);
    return await take(env, `dlr:${sanitizeIp(ip)}:${minuteStamp()}`, limit, 120);
  } catch {
    return true;
  }
}

/** Global daily quota. Counts every call; refuses past the cap
 *  unless opts.exempt (owner). Returns true when allowed. */
export async function takeGlobalQuota(env, opts = {}) {
  try {
    const limit = envInt(env, "DL_GLOBAL_DAILY", DL_GLOBAL_DAILY_DEFAULT);
    const ok = await take(env, `dlg:${dayStamp()}`, limit, 172800);
    return ok || opts.exempt === true;
  } catch {
    return true;
  }
}

/** Concurrency slot for a proxy stream. Returns a release
 *  function, or null when full. Release is best-effort. */
export async function acquireStreamSlot(env) {
  const kv = env && env.RLIBOOK_KV;
  const key = `dlc:cur:${hourStamp()}`;
  try {
    const limit = envInt(env, "DL_MAX_CONCURRENT", DL_MAX_CONCURRENT_DEFAULT);
    var slot = await takeWithBackend(env, key, limit, 7200);
    if (!slot.ok) return null;
  } catch {
    return async () => {};
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    // Atomic decrement when D1 holds the counter; KV fallback
    // mirrors whichever backend took the slot. Best-effort.
    if (slot.backend === "d1") { await atomicRefund(env, key); return; }
    if (!kv) return;
    try {
      const cur = Number((await kv.get(key)) || "0");
      if (Number.isFinite(cur) && cur > 0) {
        await kv.put(key, String(cur - 1), { expirationTtl: 7200 });
      }
    } catch { /* best-effort */ }
  };
}

/** Combined mint-side check. opts: { ip, service, owner }.
 *  Returns null when allowed, else { status, error }. */
export async function guardMint(env, opts = {}) {
  if (await downloadsKilled(env)) {
    return { status: 503, error: "downloads_paused" };
  }
  if (!opts.service && !(await takeIpRate(env, opts.ip))) {
    return { status: 429, error: "rate_limited" };
  }
  if (!(await takeGlobalQuota(env, { exempt: opts.owner === true }))) {
    return { status: 429, error: "daily_quota" };
  }
  return null;
}
