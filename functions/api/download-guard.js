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
//     leak from a dead isolate to <1h. KV race accepted (same
//     pattern as the mint counters): this is a floor, not a lock.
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

async function take(kv, key, limit, ttl) {
  let cur = Number((await kv.get(key)) || "0");
  if (!Number.isFinite(cur) || cur < 0) cur = 0;
  if (cur >= limit) return false;
  await kv.put(key, String(cur + 1), { expirationTtl: ttl });
  return true;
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
  const kv = env && env.RLIBOOK_KV;
  if (!kv) return true;
  try {
    const limit = envInt(env, "DL_RATE_PER_MIN", DL_RATE_PER_MIN_DEFAULT);
    return await take(kv, `dlr:${sanitizeIp(ip)}:${minuteStamp()}`, limit, 120);
  } catch {
    return true;
  }
}

/** Global daily quota. Counts every call; refuses past the cap
 *  unless opts.exempt (owner). Returns true when allowed. */
export async function takeGlobalQuota(env, opts = {}) {
  const kv = env && env.RLIBOOK_KV;
  if (!kv) return true;
  try {
    const limit = envInt(env, "DL_GLOBAL_DAILY", DL_GLOBAL_DAILY_DEFAULT);
    const ok = await take(kv, `dlg:${dayStamp()}`, limit, 172800);
    return ok || opts.exempt === true;
  } catch {
    return true;
  }
}

/** Concurrency slot for a proxy stream. Returns a release
 *  function, or null when full. Release is best-effort. */
export async function acquireStreamSlot(env) {
  const kv = env && env.RLIBOOK_KV;
  if (!kv) return async () => {};
  const key = `dlc:cur:${hourStamp()}`;
  try {
    const limit = envInt(env, "DL_MAX_CONCURRENT", DL_MAX_CONCURRENT_DEFAULT);
    if (!(await take(kv, key, limit, 7200))) return null;
  } catch {
    return async () => {};
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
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
