// Cloudflare Pages Function: direct newspaper download (2026-12-26).
// Route: GET /api/newspaper?id=<16-hex opaque id>
//
// Public data carries only an opaque id (source-hiding 2026-12-22).
// The generator posts the private mapping to the bot Worker KV
// `news:<id>` -> {"h","p","f","n","d"} (36h TTL, today only).
// This route resolves server-side and STREAMS the PDF directly
// (no redirect hop — the 302 to /api/bot-dl made browsers look
// stuck and named the file book-<postid> because Arabic titles
// slug to empty). Filename: "<paper name> <date>.pdf" via RFC
// 5987 filename* (Arabic preserved) + ASCII fallback, branded
// "<paper name> <date> RliBook.pdf" (user 2026-12-26). Range is
// forwarded so browsers can resume; upstream is Bot API cache
// first, then the download proxy (fetchBookUpstream, shared
// with /api/bot-dl). No PythonAnywhere anywhere in this chain.

import { isHiddenBook } from "./dl-token.js";
import { fetchBookUpstream, bookStreamHeaders, degradedResponse } from "./bot-dl.js";
import { peekValidatedStream } from "./send-to-kindle.js";

const ID_RE = /^[0-9a-f]{16}$/;

function notAvailable() {
  return new Response(
    "غير متوفر اليوم — جرّب من البوت أو ارجع بعد شوية.\nNot available today.",
    { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } },
  );
}

/** Content-Disposition with the Arabic paper name preserved. */
export function newspaperDisposition(name, date, fmt) {
  const clean = String(name || "newspaper").replace(/[\\/:*?"<>|]/g, " ").trim() || "newspaper";
  const full = `${clean}${date ? " " + date : ""} RliBook.${fmt}`;
  const ascii = full.replace(/[^\x20-\x7e]/g, "").replace(/\s+/g, " ").trim();
  const fallback = ascii && ascii !== `RliBook.${fmt}` ? ascii : `newspaper${date ? "-" + date : ""} RliBook.${fmt}`;
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(full)}`;
}

export async function onRequestGet({ request, env }) {
  const id = new URL(request.url).searchParams.get("id") || "";
  if (!ID_RE.test(id) || !env.RLIBOOK_KV) return notAvailable();
  const raw = await env.RLIBOOK_KV.get(`news:${id}`);
  if (!raw) return notAvailable();
  let map;
  try { map = JSON.parse(raw); } catch { return notAvailable(); }
  const handle = typeof map.h === "string" ? map.h.toLowerCase() : "";
  const postId = Number(map.p);
  const fmt = typeof map.f === "string" && map.f ? map.f : "pdf";
  if (!handle || !Number.isInteger(postId) || postId <= 0) return notAvailable();
  if (await isHiddenBook(env, handle, postId)) return notAvailable();
  const signingKey = (env.PROXY_SIGNING_KEY || "").trim();
  if (!signingKey) return notAvailable();
  const upstream = await fetchBookUpstream(env, {
    handle, postId, fmt, signingKey,
    range: request.headers.get("range"),
  });
  if (!upstream.ok) {
    if (upstream.degraded) return degradedResponse();
    if (upstream.status === 404) return notAvailable();
    return new Response("too_many_requests", { status: 429 });
  }
  const headers = bookStreamHeaders(fmt, "newspaper." + fmt, upstream.res, upstream.via);
  headers["content-disposition"] = newspaperDisposition(map.n, map.d, fmt);
  if (upstream.res.status === 200) {
    const peeked = await peekValidatedStream(
      upstream.res, fmt,
      upstream.res.headers && upstream.res.headers.get
        ? upstream.res.headers.get("content-type") : null);
    if (!peeked.ok) return notAvailable();
    if (peeked.length !== null) headers["content-length"] = String(peeked.length);
    return new Response(peeked.body, { status: 200, headers });
  }
  return new Response(upstream.res.body, { status: upstream.res.status, headers });
}
