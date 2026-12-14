// GET /api/session — who does the server session cookie say I am?
// The reader's localStorage label is not the truth: after the Google
// redirect flow only the HttpOnly cookie exists, so the reader asks
// here on load and mirrors the answer. DELETE signs out everywhere
// (all three provider cookies + their KV sessions).
function json(o, s = 200, extra = {}) {
  return new Response(JSON.stringify(o), {
    status: s,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
  });
}
function parseCookies(h) {
  const o = {};
  for (const p of String(h || "").split(";")) {
    const i = p.indexOf("=");
    if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  }
  return o;
}
const PROVIDERS = [
  { cookie: "rlb_web", kv: "web_session:", provider: "google" },
  { cookie: "rlb_tg", kv: "web_session_tg:", provider: "telegram" },
  { cookie: "rlb_fb", kv: "web_session_fb:", provider: "facebook" },
];
export async function onRequest(context) {
  const { request, env } = context;
  const kv = env && env.RLIBOOK_KV;
  if (!kv) return json({ ok: false, error: "session unavailable" }, 503);
  const c = parseCookies(request.headers.get("cookie"));

  if (request.method === "DELETE") {
    const clears = [];
    for (const p of PROVIDERS) {
      if (c[p.cookie]) {
        try { await kv.delete(p.kv + c[p.cookie]); } catch (e) { /* still clear */ }
      }
      clears.push(`${p.cookie}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
    }
    return json({ ok: true }, 200, { "set-cookie": clears.join(", ") });
  }

  for (const p of PROVIDERS) {
    if (!c[p.cookie]) continue;
    const id = await kv.get(p.kv + c[p.cookie]).catch(() => null);
    if (!id) continue;
    let name = p.provider;
    let email = null;
    if (p.provider === "google") {
      const rec = await kv.get("web_user:" + id, "json").catch(() => null);
      if (rec) { name = rec.name || rec.email || name; email = rec.email || null; }
    }
    return json({ ok: true, user: { provider: p.provider, id: p.provider + ":" + id, name, email } });
  }
  return json({ ok: false, error: "not signed in" }, 401);
}
