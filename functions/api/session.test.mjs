// node functions/api/session.test.mjs — mock KV, no network.
import { onRequest } from "./session.js";
let pass = 0, fail = 0;
const check = (n, c) => { c ? pass++ : fail++; console.log((c ? "  PASS " : "  FAIL ") + n); };
class MapKv {
  constructor() { this.m = new Map(); }
  async get(k, type) { const v = this.m.get(k); if (v === undefined) return null; return type === "json" ? JSON.parse(v) : v; }
  async put(k, v) { this.m.set(k, v); }
  async delete(k) { this.m.delete(k); }
}
const ctx = (kv, cookie, method = "GET") => ({
  request: new Request("https://rlibook.tech/api/session", { method, headers: cookie ? { cookie } : {} }),
  env: { RLIBOOK_KV: kv },
});
const kv = new MapKv();
await kv.put("web_session:tok-g", "sub-1");
await kv.put("web_user:sub-1", JSON.stringify({ email: "u@example.com", name: "Test User" }));
let res = await onRequest(ctx(kv, "rlb_web=tok-g"));
let body = await res.json();
check("google cookie -> user", res.status === 200 && body.user.provider === "google" && body.user.name === "Test User");
res = await onRequest(ctx(kv, ""));
check("no cookie -> 401", res.status === 401);
res = await onRequest(ctx(kv, "rlb_web=stale"));
check("stale cookie -> 401", res.status === 401);
res = await onRequest(ctx(kv, "rlb_web=tok-g", "DELETE"));
check("delete ok + clears cookie", res.status === 200 && (res.headers.get("set-cookie") || "").includes("rlb_web=;"));
res = await onRequest(ctx(kv, "rlb_web=tok-g"));
check("session gone after delete", res.status === 401);
console.log(`session: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
