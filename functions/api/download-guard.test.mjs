// Tests: download-path protection (2026-12-15).
import { downloadsKilled, takeIpRate, takeGlobalQuota, acquireStreamSlot, guardMint, atomicTake, atomicRefund } from "./download-guard.js";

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


// D1 atomic counters (2026-12-15): fake D1 with true conditional-
// UPSERT semantics (applied synchronously = atomically).
function fakeD1() {
  const rows = new Map();
  return {
    rows,
    prepare(sql) {
      return {
        _args: [],
        bind(...a) { this._args = a; return this; },
        async run() {
          if (sql.startsWith("UPDATE")) {
            const k = this._args[0];
            if (rows.has(k)) rows.set(k, Math.max(rows.get(k) - 1, 0));
          }
          return { success: true };
        },
        async first() {
          const [k, , limit] = this._args;
          const cur = rows.get(k) || 0;
          if (cur >= limit) return null;
          rows.set(k, cur + 1);
          return { n: cur + 1 };
        },
      };
    },
  };
}
{
  const env = { TG_D1: fakeD1(), DL_RATE_PER_MIN: "10" };
  const results = await Promise.all(
    Array.from({ length: 30 }, () => takeIpRate(env, "9.9.9.9")));
  check("atomic rate: exactly 10/30 parallel pass",
    results.filter(Boolean).length === 10);
}
{
  const env = { TG_D1: fakeD1(), DL_GLOBAL_DAILY: "5" };
  const results = await Promise.all(
    Array.from({ length: 20 }, () => takeGlobalQuota(env)));
  check("atomic quota: exactly 5/20 parallel pass",
    results.filter(Boolean).length === 5);
}
{
  const env = { TG_D1: fakeD1(), DL_MAX_CONCURRENT: "8" };
  const slots = await Promise.all(
    Array.from({ length: 20 }, () => acquireStreamSlot(env)));
  check("atomic concurrency: exactly 8/20 slots",
    slots.filter(Boolean).length === 8);
  await slots.find(Boolean)();
  check("atomic release frees one", !!(await acquireStreamSlot(env)));
}
{
  // D1 error -> null -> KV fallback still enforces.
  const badD1 = { prepare() { throw new Error("d1 down"); } };
  check("atomicTake d1 error = null", (await atomicTake({ TG_D1: badD1 }, "k", 1, 60)) === null);
  const env = { TG_D1: badD1, RLIBOOK_KV: fakeKv(), DL_RATE_PER_MIN: "1" };
  check("kv fallback after d1 error", await takeIpRate(env, "5.5.5.5") && !(await takeIpRate(env, "5.5.5.5")));
  check("atomicRefund no d1 = false", !(await atomicRefund({}, "k")));
}

console.log(`download-guard: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
