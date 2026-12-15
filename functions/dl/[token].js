// Cloudflare Pages Function: opaque download proxy (2026-12-15 —
// source-leak closure). Route: GET /dl/<token>
//
// The bot's download button used to carry the source identity:
// Telegram books linked /kindle/get?lib=tg&h=<channel>&p=<post>
// (long-press in Telegram reveals the channel handle) and external
// books linked the raw source file URL (long-press reveals the
// source domain). Now the button is /dl/<token> — 128 random bits,
// no payload. The pick rides in the shared KV under dlp:<token>
// (24 h TTL, written by the bot) and is resolved HERE, server-side:
//
//   GET /dl/<token>        -> landing page. Open Graph carries the
//                             BOOK TITLE only (no channel, no
//                             source domain) so even a shared link
//                             preview reveals nothing about source.
//   GET /dl/<token>?go=1   -> Telegram book: the gated delivery
//                             page (functions/kindle/get.js) rendered
//                             internally; its secondary links keep
//                             the dlp token form (bookQuery), and
//                             any h=/p= identity is scrubbed from
//                             the HTML before it leaves.
//                             External book: the file streams
//                             through OUR domain (fetch follows
//                             redirects server-side; the browser
//                             never sees the source URL/host).
//   unknown/expired token  -> neutral 404, generic OG, no source.
//
// The download budget is unchanged: Telegram books still mint via
// kindle/get (5/day caps, hidden gate); external books stay free
// and unlimited, exactly as the titled button was before.

import { resolveDlProxy, DL_PROXY_TOKEN_RE } from "../api/dl-token.js";
import { onRequest as kindleGetOnRequest } from "../kindle/get.js";

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const CSS = "body{font-family:system-ui,Tahoma,sans-serif;max-width:640px;"
  + "margin:0 auto;padding:1rem;line-height:1.7;color:#1c1c1c;background:#fdfdf8}"
  + "h1{font-size:1.4rem}.btn{display:inline-block;padding:.6rem 1.2rem;"
  + "margin:.6rem 0;border-radius:6px;background:#0b5cad;color:#fff;"
  + "text-decoration:none;font-weight:600}.note{color:#555;font-size:.9rem}";

/** Landing / expired page. OG = book title only, never source. */
export function dlPage(title, bodyHtml, status = 200) {
  const ogTitle = title ? title + " — RliBook" : "RliBook";
  return new Response("<!DOCTYPE html>\n<html lang=\"ar\" dir=\"rtl\">\n<head>\n"
    + "<meta charset=\"utf-8\">\n"
    + "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n"
    + "<meta name=\"robots\" content=\"noindex,nofollow\">\n"
    + "<meta property=\"og:type\" content=\"website\">\n"
    + "<meta property=\"og:site_name\" content=\"RliBook\">\n"
    + "<meta property=\"og:title\" content=\"" + esc(ogTitle) + "\">\n"
    + "<meta property=\"og:description\" content=\"تنزيل الكتاب من RliBook\">\n"
    + "<title>" + esc(ogTitle) + "</title>\n"
    + "<style>" + CSS + "</style>\n</head>\n<body>\n"
    + "<h1>RliBook</h1>\n" + bodyHtml + "\n</body></html>", {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

function expiredPage() {
  return dlPage("", "<p>انتهت صلاحية هذا الرابط — اطلب الكتاب مجدداً من البوت أو ابحث عنه في الموقع.</p>\n"
    + "<p><a href=\"/\">← الرئيسية</a></p>", 404);
}

/** Scrub any h=<handle>&p=<post> identity from rendered HTML,
 *  replacing it with the dlp token form the endpoints resolve. */
export function scrubIdentity(html, pick, token) {
  if (!pick || pick.kind !== "tg") return html;
  const enc = encodeURIComponent(pick.handle);
  return html
    .split("h=" + enc + "&amp;p=" + pick.postId).join("dlp=" + token)
    .split("h=" + enc + "&p=" + pick.postId).join("dlp=" + token)
    .split("h=" + pick.handle + "&amp;p=" + pick.postId).join("dlp=" + token)
    .split("h=" + pick.handle + "&p=" + pick.postId).join("dlp=" + token);
}

function safeDownloadName(title, format) {
  const base = String(title || "book").replace(/[\\/:*?"<>|]/g, " ").trim().slice(0, 120) || "book";
  const ext = /^[a-z0-9]{2,10}$/.test(format || "") ? format : "bin";
  return base + "." + ext;
}

/** SSRF guard for the external stream: https only, no credentials,
 *  no localhost / private-IP literal hosts. The URL comes from the
 *  bot's catalog stash, never from the request. */
export function extUrlAllowed(raw) {
  let u;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== "https:" || u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b] = host.split(".").map(Number);
    if (a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 169 && b === 254)) return false;
  }
  if (host.includes(":")) return false; // IPv6 literal
  return true;
}

export async function onRequest(context) {
  const { request, env, params } = context;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return dlPage("", "<p>هذه الصفحة تعمل برابط GET فقط.</p>", 405);
  }
  const token = String((params && params.token) || "").trim();
  if (!DL_PROXY_TOKEN_RE.test(token)) return expiredPage();
  const pick = await resolveDlProxy(env, token);
  if (!pick) return expiredPage();

  const url = new URL(request.url);
  const go = url.searchParams.get("go") === "1";
  const fmtLabel = (pick.format || "").toUpperCase();
  if (!go) {
    const titleLine = pick.title
      ? "<p>الكتاب: «" + esc(pick.title) + "»" + (fmtLabel ? " (" + esc(fmtLabel) + ")" : "") + "</p>\n"
      : "";
    return dlPage(pick.title,
      titleLine
      + "<p><a class=\"btn\" href=\"/dl/" + token + "?go=1\">📥 تنزيل الكتاب"
      + (fmtLabel ? " (" + esc(fmtLabel) + ")" : "") + "</a></p>\n"
      + "<p class=\"note\">رابط مؤقت صالح لمدة ٢٤ ساعة — إن انتهى، اطلب الكتاب مجدداً من البوت.</p>");
  }

  if (pick.kind === "tg") {
    // Render the gated delivery page internally. The synthetic
    // request carries the identity server-side only; the response
    // HTML is scrubbed back to the dlp form before it leaves.
    const inner = new URL(url.origin + "/kindle/get");
    inner.searchParams.set("lib", "tg");
    inner.searchParams.set("dlp", token);
    if (pick.format) inner.searchParams.set("f", pick.format);
    const dpi = url.searchParams.get("dpi");
    if (dpi) inner.searchParams.set("dpi", dpi);
    const headers = new Headers();
    for (const h of ["user-agent", "cookie", "cf-connecting-ip", "accept-language"]) {
      const v = request.headers.get(h);
      if (v) headers.set(h, v);
    }
    const res = await kindleGetOnRequest({
      request: new Request(inner.toString(), { method: "GET", headers }),
      env,
    });
    const html = scrubIdentity(await res.text(), pick, token);
    return new Response(html, {
      status: res.status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    });
  }

  // External book: stream through our domain.
  if (!extUrlAllowed(pick.url)) return expiredPage();
  const upstreamHeaders = { "User-Agent": "RliBook/1.0" };
  const range = request.headers.get("range");
  if (range) upstreamHeaders.Range = range;
  let upstream;
  try {
    upstream = await fetch(pick.url, {
      method: request.method === "HEAD" ? "HEAD" : "GET",
      headers: upstreamHeaders,
      redirect: "follow",
    });
  } catch {
    return dlPage(pick.title, "<p>تعذّر جلب الملف الآن — حاول مجدداً بعد دقيقة.</p>", 502);
  }
  if (!upstream.ok && upstream.status !== 206) {
    return dlPage(pick.title, "<p>تعذّر جلب الملف الآن — حاول مجدداً بعد دقيقة.</p>", 502);
  }
  const name = safeDownloadName(pick.title, pick.format);
  const headers = {
    "content-type": upstream.headers.get("content-type") || "application/octet-stream",
    "content-disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(name),
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  };
  for (const h of ["content-length", "content-range", "accept-ranges"]) {
    const v = upstream.headers.get(h);
    if (v) headers[h] = v;
  }
  return new Response(request.method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    headers,
  });
}
