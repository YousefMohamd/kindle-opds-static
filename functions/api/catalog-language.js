// Cloudflare Pages Function: catalog language choice (RliBook).
// Route: GET/POST /api/catalog-language
//
//   GET  /api/catalog-language[?fp=<fingerprint>]
//     -> 200 JSON { ok:true, linked:bool, lang:"ar"|"en"|null }
//        The language the user picked for their catalog file
//        (Arabic or English UI inside the catalog). null = no
//        choice stored yet (default Arabic). Anonymous -> linked:false.
//   POST /api/catalog-language  (JSON body { "lang": "ar"|"en" })
//     -> 200 JSON { ok:true, lang } — stores the choice.
//        Requires a linked identity (?fp= or the rlb_fp cookie);
//        anonymous -> 401. Invalid lang -> 400. No KV -> 503.
//
// STORAGE CONTRACT (shared with the bot — the catalog sender reads
// the same key when it builds the user's catalog file):
//   KV key `catalog-lang:<tg_id>` = "ar" | "en" (plain string).
// Identity resolves exactly like /api/identify: fp:<token> ->
// {"tg_id": N}, or the rlb_fp cookie. A fingerprint only ever
// writes its OWN owner's key (same bounded threat model as
// identify.js — a stolen fp can only change its own catalog
// language, never anyone else's, and the owner can revoke it).
// The homepage also keeps a localStorage copy (rlb_catalog_lang)
// so an anonymous visitor's choice survives until they link.

import { parseCookies, COOKIE_NAME, resolveFp } from "./identify.js";

const LANGS = new Set(["ar", "en"]);
const KV_KEY = (tgId) => "catalog-lang:" + tgId;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function resolveIdentity(env, request) {
  const url = new URL(request.url);
  const fp = ((url.searchParams.get("fp") || "").trim()
    || (parseCookies(request.headers.get("Cookie") || "")[COOKIE_NAME] || "").trim());
  if (!fp) return null;
  return resolveFp(env, fp);
}

export async function onRequest(context) {
  const { request, env } = context;
  if (!env.RLIBOOK_KV) {
    return json({ ok: false, error: "E_NO_KV" }, 503);
  }
  if (request.method === "GET") {
    const who = await resolveIdentity(env, request);
    if (!who) return json({ ok: true, linked: false, lang: null });
    let lang = null;
    try {
      const raw = await env.RLIBOOK_KV.get(KV_KEY(who.tg_id));
      lang = raw && LANGS.has(String(raw).trim()) ? String(raw).trim() : null;
    } catch { lang = null; }
    return json({ ok: true, linked: true, lang });
  }
  if (request.method === "POST") {
    const who = await resolveIdentity(env, request);
    if (!who) return json({ ok: false, error: "E_NOT_LINKED" }, 401);
    let body = null;
    try {
      body = await request.json();
    } catch { body = null; }
    const lang = body && typeof body.lang === "string" ? body.lang.trim() : "";
    if (!LANGS.has(lang)) {
      return json({ ok: false, error: "E_BAD_LANG" }, 400);
    }
    try {
      await env.RLIBOOK_KV.put(KV_KEY(who.tg_id), lang);
    } catch {
      return json({ ok: false, error: "E_STORE_FAILED" }, 500);
    }
    return json({ ok: true, lang });
  }
  return json({ ok: false, error: "E_METHOD" }, 405);
}
