// Tests: download-path protection (2026-12-15).
import { downloadsKilled, takeIpRate, takeGlobalQuota, acquireStreamSlot, guardMint, guardStream, takeMintCaps } from "./download-guard.js";

let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) { pass++; } else { fail++; console.log("FAIL:", name); }
}
function fakeKv() {
  const m = new Map();
  return {
    map: m,
    async get(k) { return m.has(k) ? m.get(k) : null; },
    async put(k, v) { m.set(k, v); },
  };
}

// Kill switch: env var needs no KV; KV key works; absent = open.
check("env kill", await downloadsKilled({ DOWNLOAD_KILL_SWITCH: "1" }));
check("no kill", !(await downloadsKilled({ RLIBOOK_KV: fakeKv() })));
{
  const kv = fakeKv(); await kv.put("dl:kill", "1");
  check("kv kill", await downloadsKilled({ RLIBOOK_KV: kv }));
  const g = await guardMint({ RLIBOOK_KV: kv }, { ip: "1.2.3.4" });
  check("guardMint killed 503", g && g.status === 503 && g.error === "downloads_paused");
}
// Per-IP rate: limit 3 via env.
{
  const env = { RLIBOOK_KV: fakeKv(), DL_RATE_PER_MIN: "3" };
  check("rate 1-3 ok", await takeIpRate(env, "1.1.1.1") && await takeIpRate(env, "1.1.1.1") && await takeIpRate(env, "1.1.1.1"));
  check("rate 4 refused", !(await takeIpRate(env, "1.1.1.1")));
  check("other ip unaffected", await takeIpRate(env, "2.2.2.2"));
  const g = await guardMint(env, { ip: "1.1.1.1" });
  check("guardMint rate 429", g && g.status === 429 && g.error === "rate_limited");
  check("service skips rate", (await guardMint(env, { ip: "1.1.1.1", service: true })) === null);
}
// Global quota: limit 2, owner exempt from refusal.
{
  const env = { RLIBOOK_KV: fakeKv(), DL_GLOBAL_DAILY: "2" };
  check("quota 1-2 ok", await takeGlobalQuota(env) && await takeGlobalQuota(env));
  check("quota 3 refused", !(await takeGlobalQuota(env)));
  check("owner exempt", await takeGlobalQuota(env, { exempt: true }));
}
// Concurrency: limit 2, release frees a slot.
{
  const env = { RLIBOOK_KV: fakeKv(), DL_MAX_CONCURRENT: "2" };
  const r1 = await acquireStreamSlot(env);
  const r2 = await acquireStreamSlot(env);
  check("slots 1-2", !!r1 && !!r2);
  check("slot 3 refused", (await acquireStreamSlot(env)) === null);
  await r1();
  check("release frees", !!(await acquireStreamSlot(env)));
}
// No KV: fail open except env kill.
check("no kv rate open", await takeIpRate({}, "1.1.1.1"));
check("no kv quota open", await takeGlobalQuota({}));
check("no kv slot open", !!(await acquireStreamSlot({})));

// Atomic DO path (2026-12-15): a serialized fake guard server
// (one queue = the DO's single thread) behind global fetch.
// Parallel bursts must respect limits EXACTLY — the KV version
// let 100/100 through a limit of 10.
{
  const counters = new Map();
  let slots = 0;
  let queue = Promise.resolve();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const run = async () => {
      const body = JSON.parse(init.body);
      const take = (key, limit, exempt) => {
        const cur = counters.get(key) || 0;
        if (!exempt && cur >= limit) return false;
        counters.set(key, cur + 1);
        return true;
      };
      let out;
      if (body.op === "mint") {
        if (body.service !== true && !take("rate:" + body.ip, body.rateLimit)) out = { ok: false, error: "rate_limited" };
        else if (!take("quota", body.quotaLimit, body.owner)) out = { ok: false, error: "daily_quota" };
        else out = { ok: true };
      } else if (body.op === "stream") {
        if (!take("rate:" + body.ip, body.rateLimit)) out = { ok: false, error: "rate_limited" };
        else if (!take("quota", body.quotaLimit, false)) out = { ok: false, error: "daily_quota" };
        else if (slots >= body.slotLimit) out = { ok: false, error: "too_many_concurrent" };
        else { slots++; out = { ok: true, slotId: "s" + slots }; }
      } else if (body.op === "release") { slots = Math.max(0, slots - 1); out = { ok: true }; }
      else if (body.op === "mintcaps") {
        if (body.service !== true && !take("mintip:" + body.ip, body.ipLimit)) out = { ok: false, error: "mint_cap_ip" };
        else if (!take("mintuser:" + body.userKey, body.userLimit)) out = { ok: false, error: "mint_cap_user" };
        else out = { ok: true };
      } else out = { ok: false, error: "unknown" };
      return { ok: true, json: async () => out };
    };
    queue = queue.then(run, run);
    return queue;
  };
  const env = { RLIBOOK_KV: fakeKv(), DL_TOKEN_SERVICE_KEY: "test-key",
    DL_RATE_PER_MIN: "10", DL_GLOBAL_DAILY: "100000", DL_MAX_CONCURRENT: "8" };
  const mints = await Promise.all(Array.from({ length: 100 }, () => guardMint(env, { ip: "9.9.9.9" })));
  check("DO mint burst: exactly 10/100 allowed", mints.filter((g) => g === null).length === 10);
  check("DO mint burst: 90 rate_limited", mints.filter((g) => g && g.error === "rate_limited").length === 90);
  const streams = await Promise.all(Array.from({ length: 20 }, (_, i) => guardStream(env, { ip: "8.8.8." + i })));
  check("DO stream burst: exactly 8/20 slots", streams.filter((g) => g.release).length === 8);
  check("DO stream burst: 12 too_many_concurrent", streams.filter((g) => g.error === "too_many_concurrent").length === 12);
  const caps = await Promise.all(Array.from({ length: 20 }, () =>
    takeMintCaps(env, { ip: "7.7.7.7", userKey: "fp:x", ipLimit: 5, userLimit: 5 })));
  check("DO mintcaps burst: exactly 5/20 allowed", caps.filter((g) => g === null).length === 5);
  // Kill switch still wins locally before any counter.
  await env.RLIBOOK_KV.put("dl:kill", "1");
  const killed = await guardStream(env, { ip: "8.8.8.1" });
  check("kill switch beats DO stream", killed.status === 503 && killed.error === "downloads_paused");
  globalThis.fetch = realFetch;
}

console.log(`download-guard: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
