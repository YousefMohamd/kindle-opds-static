// Tests: download-path protection (2026-12-15).
import { downloadsKilled, takeIpRate, takeGlobalQuota, acquireStreamSlot, guardMint } from "./download-guard.js";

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

console.log(`download-guard: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
