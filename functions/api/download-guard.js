// Cloudflare Pages Function helper: download-path protection
// (RliBook, website phase 2026-12-15; atomic counters later the
// same day). Download became visible to everyone (desktop +
// mobile, no UA gate), so the mint/stream path gets an abuse
// floor:
//
//   * Kill switch — env DOWNLOAD_KILL_SWITCH="1" OR KV key
//     `dl:kill` present -> every mint/stream refused 503
//     "downloads_paused". One KV put stops downloads in seconds
//     without a deploy; deleting the key resumes. Checked
//     LOCALLY first, before any counter. Email/reader paths are
//     untouched (they do not call this guard).
//   * Per-IP minute rate (default 10/min, env DL_RATE_PER_MIN),
//     global daily quota (default 2000/day, env DL_GLOBAL_DAILY,
//     owner counted but never refused), stream concurrency
//     (default 8, env DL_MAX_CONCURRENT), and the daily mint
//     caps (5/IP + 5/user in dl-token.js).
//
// ATOMICITY (2026-12-15): the counters above first lived in KV
// with read-modify-write, and a parallel burst broke every one
// (measured: rate limit 10 let 100/100 through, slot limit 8
// granted 20/20 — every isolate read the same stale value).
// They now live in the bot Worker's Durable Object, reached
// through its Bearer-gated POST /api/dl-guard (shared
// DL_TOKEN_SERVICE_KEY, the same secret book-ai uses), where
// check-and-increment is one storage transaction and parallel
// callers serialize: limits are exact, mint rate+quota and
// stream rate+quota+slot are all-or-nothing, slots are leases
// that self-free. KV remains ONLY as a fallback when the guard
// endpoint is unreachable or unconfigured — a bot outage then
// degrades to the old floor instead of locking out readers
// (abuse stays bounded by token TTL + the proxy's own limits).
//
// Turnstile decision (2026-12-15): NOT enforced on the download
// path. The mint is server-side from /kindle/get (Kindle browser
// has no JS challenge), and KOReader (/api/opds-dl) cannot solve
// one at all — enforcing it would break exactly the e-reader
// users the path exists for. Rate + quota + kill switch are the
// substitute; Turnstile stays on reading-sync where a real
// browser is guaranteed.

export const DL_RATE_PER_MIN_DEFAULT = 10;
export const DL_GLOBAL_DAILY_DEFAULT = 2000;
export const DL_MAX_CONCURRENT_DEFAULT = 8;
export const DL_GUARD_URL_DEFAULT =
  "https://rlibook-bot.mohamedyou1357.workers.dev/api/dl-guard";
/** Stream slot lease: a KOReader download of a large book over
 *  the 0.67MB/s proxy can run minutes; 1h bounds a leaked slot
 *  (dead isolate, lost release) without cutting real streams. */
export const DL_SLOT_LEASE_SECONDS = 3600;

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

/** One atomic guard call to the bot DO. Returns the parsed
 *  { ok, error?, slotId? } or null when unconfigured/unreachable
 *  (caller falls back to KV). A refusal is a value, not null. */
async function guardCall(env, payload) {
  const secret = ((env && env.DL_TOKEN_SERVICE_KEY) || "").trim();
  if (!secret) return null;
  const url = ((env && env.DL_GUARD_URL) || DL_GUARD_URL_DEFAULT).trim();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || typeof data.ok !== "boolean") return null;
    return data;
  } catch {
    return null;
  }
}

// --- KV fallback (pre-atomic behaviour, outage floor only) ---

async function take(kv, key, limit, ttl) {
  let cur = Number((await kv.get(key)) || "0");
  if (!Number.isFinite(cur) || cur < 0) cur = 0;
  if (cur >= limit) return false;
  await kv.put(key, String(cur + 1), { expirationTtl: ttl });
  return true;
}

async function kvTakeIpRate(env, ip) {
  const kv = env && env.RLIBOOK_KV;
  if (!kv) return true;
  try {
    const limit = envInt(env, "DL_RATE_PER_MIN", DL_RATE_PER_MIN_DEFAULT);
    return await take(kv, `dlr:${sanitizeIp(ip)}:${minuteStamp()}`, limit, 120);
  } catch {
    return true;
  }
}

async function kvTakeGlobalQuota(env, opts = {}) {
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

async function kvAcquireStreamSlot(env) {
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

// --- Public API ---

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
  const r = await guardCall(env, {
    op: "rate", ip: sanitizeIp(ip),
    rateLimit: envInt(env, "DL_RATE_PER_MIN", DL_RATE_PER_MIN_DEFAULT),
  });
  if (r) return r.ok;
  return kvTakeIpRate(env, ip);
}

/** Global daily quota. Counts every call; refuses past the cap
 *  unless opts.exempt (owner). Returns true when allowed. */
export async function takeGlobalQuota(env, opts = {}) {
  const r = await guardCall(env, {
    op: "quota", owner: opts.exempt === true,
    quotaLimit: envInt(env, "DL_GLOBAL_DAILY", DL_GLOBAL_DAILY_DEFAULT),
  });
  if (r) return r.ok;
  return kvTakeGlobalQuota(env, opts);
}

/** Concurrency slot for a proxy stream. Returns a release
 *  function, or null when full. Release is best-effort; the DO
 *  lease self-frees within DL_SLOT_LEASE_SECONDS regardless. */
export async function acquireStreamSlot(env) {
  const r = await guardCall(env, {
    op: "slot",
    slotLimit: envInt(env, "DL_MAX_CONCURRENT", DL_MAX_CONCURRENT_DEFAULT),
    leaseSeconds: DL_SLOT_LEASE_SECONDS,
  });
  if (r) {
    if (!r.ok) return null;
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      await guardCall(env, { op: "release", slotId: r.slotId });
    };
  }
  return kvAcquireStreamSlot(env);
}

/** Combined mint-side check, atomic in the DO (rate + quota
 *  all-or-nothing). opts: { ip, service, owner }.
 *  Returns null when allowed, else { status, error }. */
export async function guardMint(env, opts = {}) {
  if (await downloadsKilled(env)) {
    return { status: 503, error: "downloads_paused" };
  }
  const r = await guardCall(env, {
    op: "mint",
    ip: sanitizeIp(opts.ip),
    service: opts.service === true,
    owner: opts.owner === true,
    rateLimit: envInt(env, "DL_RATE_PER_MIN", DL_RATE_PER_MIN_DEFAULT),
    quotaLimit: envInt(env, "DL_GLOBAL_DAILY", DL_GLOBAL_DAILY_DEFAULT),
  });
  if (r) return r.ok ? null : { status: 429, error: r.error || "rate_limited" };
  if (!opts.service && !(await kvTakeIpRate(env, opts.ip))) {
    return { status: 429, error: "rate_limited" };
  }
  if (!(await kvTakeGlobalQuota(env, { exempt: opts.owner === true }))) {
    return { status: 429, error: "daily_quota" };
  }
  return null;
}

/** Combined stream-side check (KOReader): kill switch, then
 *  rate + quota + concurrency slot atomically in the DO.
 *  Returns { release } when allowed, else { status, error }. */
export async function guardStream(env, opts = {}) {
  if (await downloadsKilled(env)) {
    return { status: 503, error: "downloads_paused" };
  }
  const r = await guardCall(env, {
    op: "stream",
    ip: sanitizeIp(opts.ip),
    service: false,
    owner: false,
    rateLimit: envInt(env, "DL_RATE_PER_MIN", DL_RATE_PER_MIN_DEFAULT),
    quotaLimit: envInt(env, "DL_GLOBAL_DAILY", DL_GLOBAL_DAILY_DEFAULT),
    slotLimit: envInt(env, "DL_MAX_CONCURRENT", DL_MAX_CONCURRENT_DEFAULT),
    leaseSeconds: DL_SLOT_LEASE_SECONDS,
  });
  if (r) {
    if (!r.ok) return { status: 429, error: r.error || "rate_limited" };
    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        await guardCall(env, { op: "release", slotId: r.slotId });
      },
    };
  }
  if (!(await kvTakeIpRate(env, opts.ip))) return { status: 429, error: "rate_limited" };
  if (!(await kvTakeGlobalQuota(env))) return { status: 429, error: "daily_quota" };
  const release = await kvAcquireStreamSlot(env);
  if (!release) return { status: 429, error: "too_many_concurrent" };
  return { release };
}

/** Daily mint caps (dl-token): per-IP + per-user, atomic
 *  both-or-neither in the DO. opts: { ip, userKey, service,
 *  ipLimit, userLimit }. Returns null when allowed, else
 *  { status: 429, error: "mint_cap_ip" | "mint_cap_user" }.
 *  KV fallback mirrors the old takeCounter/refund semantics. */
export async function takeMintCaps(env, opts = {}) {
  const r = await guardCall(env, {
    op: "mintcaps",
    ip: sanitizeIp(opts.ip),
    userKey: String(opts.userKey || "anon").slice(0, 128),
    service: opts.service === true,
    ipLimit: opts.ipLimit,
    userLimit: opts.userLimit,
  });
  if (r) return r.ok ? null : { status: 429, error: r.error || "mint_cap_user" };
  const kv = env && env.RLIBOOK_KV;
  if (!kv) return null;
  const day = dayStamp();
  try {
    let ipCounted = false;
    if (opts.service !== true) {
      const ipKey = `dlt:ip:${sanitizeIp(opts.ip)}:${day}`;
      if (!(await take(kv, ipKey, opts.ipLimit, 86400))) {
        return { status: 429, error: "mint_cap_ip" };
      }
      ipCounted = true;
      var ipKeyRef = ipKey;
    } else {
      await take(kv, `dlt:svc:${day}`, Number.MAX_SAFE_INTEGER, 86400);
    }
    const userKey = `dlt:${String(opts.userKey || "anon").slice(0, 128)}:${day}`;
    if (!(await take(kv, userKey, opts.userLimit, 86400))) {
      if (ipCounted) {
        try {
          const cur = Number((await kv.get(ipKeyRef)) || "0");
          if (Number.isFinite(cur) && cur > 0) {
            await kv.put(ipKeyRef, String(cur - 1), { expirationTtl: 86400 });
          }
        } catch { /* best-effort refund */ }
      }
      return { status: 429, error: "mint_cap_user" };
    }
    return null;
  } catch {
    return null; // KV hiccup: fail open, count nothing
  }
}
