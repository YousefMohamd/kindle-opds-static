// Cloudflare Pages Function: direct newspaper download (2026-12-26).
// Route: GET /api/newspaper?id=<16-hex opaque id from newspapers.json>
//
// The public newspapers data carries only an opaque id (source-hiding
// rule 2026-12-22: no t.me links, no handles in any public layer).
// The newspapers generator knows the real (handle, post_id) and posts
// the private mapping to the bot Worker, which stores it in KV as
// `news:<id>` -> {"h": handle, "p": post_id, "f": "pdf"} with a short
// TTL (today's issue only). This route resolves the id server-side,
// mints the same single-book download token every other download
// uses, and redirects to /api/bot-dl — the user clicks the newspaper
// name and gets the PDF directly; the source never appears in any
// URL, page, or response.
//
// Until the generator mapping lands, every id answers an honest 404
// ("غير متوفر اليوم") — never a source link, never a dead t.me page.

import { makeToken, isHiddenBook } from "./dl-token.js";

const ID_RE = /^[0-9a-f]{16}$/;

function notAvailable() {
  return new Response(
    "غير متوفر اليوم — جرّب من البوت أو ارجع بعد شوية.\nNot available today.",
    { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } },
  );
}

export async function onRequestGet({ request, env }) {
  const id = new URL(request.url).searchParams.get("id") || "";
  if (!ID_RE.test(id)) return notAvailable();
  if (!env.RLIBOOK_KV) return notAvailable();
  const raw = await env.RLIBOOK_KV.get(`news:${id}`);
  if (!raw) return notAvailable();
  let map;
  try { map = JSON.parse(raw); } catch { return notAvailable(); }
  const handle = typeof map.h === "string" ? map.h.toLowerCase() : ""; // bot-dl token verify accepts lowercase handles only (arabJournalism has a capital)
  const postId = Number(map.p);
  const fmt = typeof map.f === "string" && map.f ? map.f : "pdf";
  if (!handle || !Number.isInteger(postId) || postId <= 0) return notAvailable();
  if (await isHiddenBook(env, handle, postId)) return notAvailable();
  const signingKey = (env.PROXY_SIGNING_KEY || "").trim();
  if (!signingKey) return notAvailable();
  const token = await makeToken(
    signingKey, handle, postId, fmt, 600, Math.floor(Date.now() / 1000),
  );
  return Response.redirect(
    new URL(`/api/bot-dl?t=${encodeURIComponent(token)}`, request.url).toString(),
    302,
  );
}
