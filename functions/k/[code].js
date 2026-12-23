// Cloudflare Pages Function: short-link resolver (RliBook).
// Route: GET /k/<code> — functions/k/[code].js (a dynamic-segment
// file: functions/k.js alone would match only the bare /k path, not
// /k/<code>, so the resolver lives here).
//
//   GET /k/Ab3dEf9hJk2mNn4p -> 302 to the stored download target
//   GET /k/<unknown|expired> -> 404 HTML page (expired link, not a download)
//
// The code is the random 16-char key written by issueShortLink in
// functions/api/dl-token.js (`k:<code>` in KV, 10-minute TTL). The
// target is the signed proxy URL for Telegram books and the public
// acquisition URL for OPDS books (see dl-token.js — the proxy cannot
// serve OPDS lib:id tokens yet). A code resolves to exactly ONE
// target: a code minted for book A never resolves to book B.
// SINGLE-USE (2026-11-16, REVERSAL of design decision D5): the first
// successful resolve DELETES the entry, so a replay (a shared or
// re-tapped link) 404s. D5 kept links re-usable for 10 minutes on the
// grounds that a failed first tap would burn the link for no real
// security gain; the research review concluded single-use + the
// per-device 5/day mint budget is the stronger free-tier gate, and
// the tradeoff is accepted: a failed first tap burns the link and the
// user mints a fresh one from the delivery page (1 of 5/day). Honest
// limit: KV has no atomic get-and-delete, so two requests in the same
// instant can both resolve; and the raw signed proxy URL inside the
// target stays replayable within its 10 minutes (closing that needs
// a proxy-repo change). The short link is the only link users see.
// No KV binding -> 404 (there is nothing to resolve against).
// `no-store` everywhere, so a sticky cache can never serve one
// user's redirect to another.
//
// OPDS SHORT LINK (2026-12-01, REVISED — supersedes "yous" + 4
// random digits) — CONTRACT, fixed by the user:
//   Format: the USER's first name only (no second name,
//     transliterated to lowercase Latin, e.g. yousef) + their
//     fingerprint NUMBER (last 6 decimal digits of the first 8
//     base64url chars of the fingerprint, decoded as a 48-bit
//     int) — e.g. yousef847316. Generation happens in the BOT;
//     this file only RESOLVES, and this comment is the contract
//     both sides implement against. Legacy "yousNNNN" codes minted
//     before 2026-12-01 keep resolving (they are permanent until
//     revoked, like the new codes).
//   KV (same RLIBOOK_KV namespace, id b5c90a91d24c424db87bf09e3883654f):
//     op:<code>  -> JSON { fp, tg_id, created_at }   (fp = the 22-char
//                    catalog fingerprint, tg_id = the owner's Telegram id)
//     opf:<tg_id> -> code   (reverse index, ONE code per user)
//   One code per user, PERMANENT until revoked (deleting op:<code>
//   revokes it; the reverse key is deleted with it). On collision
//   the issuer regenerates — generation itself happens in the BOT
//   (another track implements it); this file only RESOLVES, and this
//   comment is the contract both sides implement against.
//   Routing is by LENGTH + PATTERN (this file): 16 chars = the
//   single-use download links above (untouched); a lowercase
//   Latin name + 6 digits (or a legacy "yous" + 4 digits) = the
//   OPDS short link; anything else -> 404.
//   Rate limit (MANDATORY): 20 attempts/hour/IP, key
//   opl:<ip>:<YYYY-MM-DDTHH> in the same KV, TTL 3600 s; over the
//   limit -> 429 (reveals nothing about the code — it is per-IP).
//   Unknown / malformed / revoked code -> the SAME uniform 404 page
//   for every code (never leak whether a code exists).
//   Behaviour: GET /k/<code> -> 302 to /opds/<fp>/, no-store.
//   Fallback (KOReader's 302-following is UNTESTED — no KOReader
//   device is available here; a real-device test is still owed by
//   the user): any extra path after the code serves the OPDS feed
//   DIRECTLY, no redirect — /k/<code>/ is the personal root feed,
//   /k/<code>/telegram the Telegram feed, /k/<code>/private the
//   private feed, etc. — by dispatching to functions/opds/[[fp]].js
//   with a synthetic request. The fallback response is forced
//   no-store, like the 302, so a personal feed is never cached
//   under a shared URL.

import { resolveAndConsumeShortLink, resolveShortLink } from "../api/dl-token.js";
import { onRequest as opdsOnRequest } from "../opds/[[fp]].js";
import { bookHeadOk } from "../api/send-to-kindle.js";

function notFoundPage() {
  const body = "<!DOCTYPE html>\n<html lang=\"ar\" dir=\"rtl\">\n<head>\n"
    + "<meta charset=\"utf-8\">\n"
    + "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n"
    + "<title>انتهى الرابط — RliBook</title>\n"
    + "<style>body{font-family:system-ui,Tahoma,sans-serif;max-width:760px;"
    + "margin:0 auto;padding:1rem;line-height:1.7;color:#1c1c1c;background:#fdfdf8}"
    + "a{color:#0b5cad}</style>\n</head>\n<body>\n"
    + "<h1>RliBook</h1>\n"
    + "<p>هذا الرابط يعمل مرة واحدة فقط، خلال 10 دقائق، ولكتاب واحد — إن استُخدم من قبل أو انتهت صلاحيته، عُد إلى صفحة الكتاب واضغط «احصل على الكتاب على جهازك» مجدداً ليصلك رابط جديد.</p>\n"
    + "<p>عُد إلى صفحة الكتاب واضغط «احصل على الكتاب على جهازك» مجدداً ليصلك رابط جديد.</p>\n"
    + "<p><a href=\"/\">← الرئيسية</a> · "
    + "<a href=\"/telegram/\">فهرس تيليجرام</a></p>\n</body></html>";
  return new Response(body, {
    status: 404,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

// ---- OPDS short link (2026-12-01, see the contract above) --------
// New format: <lowercase-latin-first-name><6 digits> (e.g.
// yousef847316); legacy "yousNNNN" codes keep resolving.
export const OPDS_CODE_RE = /^[a-z]{1,32}\d{6}$|^yous[0-9]{4}$/;
const OPDS_FP_RE = /^[A-Za-z0-9_-]{22}$/;
export const OPDS_RATE_LIMIT_PER_HOUR = 20;

function opdsNotFoundPage() {
  const body = "<!DOCTYPE html>\n<html lang=\"ar\" dir=\"rtl\">\n<head>\n"
    + "<meta charset=\"utf-8\">\n"
    + "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n"
    + "<title>الرابط غير موجود — RliBook</title>\n"
    + "<style>body{font-family:system-ui,Tahoma,sans-serif;max-width:760px;"
    + "margin:0 auto;padding:1rem;line-height:1.7;color:#1c1c1c;background:#fdfdf8}"
    + "a{color:#0b5cad}</style>\n</head>\n<body>\n"
    + "<h1>RliBook</h1>\n"
    + "<p>هذا الرابط غير موجود أو أُلغي — اطلب رابط كتالوج جديد من البوت (@RliBook_bot ← /kindle).</p>\n"
    + "<p><a href=\"/\">← الرئيسية</a> · "
    + "<a href=\"/telegram/\">فهرس تيليجرام</a></p>\n</body></html>";
  return new Response(body, {
    status: 404,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

// Resolve an OPDS short code to its fingerprint, or null. A missing
// key, a malformed record, or a bad fingerprint all read as null —
// the caller answers the same uniform 404 for all three, so a
// caller can never tell whether a code exists. The entry is NEVER
// deleted here (OPDS codes are permanent, unlike the single-use
// download codes above). Exported for tests.
export async function resolveOpdsCode(env, code) {
  const kv = env && env.RLIBOOK_KV;
  if (!kv) return null;
  try {
    const rec = await kv.get("op:" + code, "json");
    if (!rec || typeof rec !== "object") return null;
    if (!OPDS_FP_RE.test(rec.fp || "")) return null;
    const tg = Number(rec.tg_id);
    if (!Number.isSafeInteger(tg) || tg <= 0) return null;
    return rec.fp;
  } catch (e) {
    console.warn("[k] OPDS code lookup failed:", e && e.message);
    return null;
  }
}

function clientIp(request) {
  const cf = (request.headers.get("cf-connecting-ip") || "").trim();
  if (cf) return cf.slice(0, 64).replace(/[^A-Za-z0-9.:-]/g, "_");
  const xff = (request.headers.get("x-forwarded-for") || "").split(",")[0].trim();
  if (xff) return xff.slice(0, 64).replace(/[^A-Za-z0-9.:-]/g, "_");
  return "unknown";
}

// One rate-limit counter: { over }. Same shape as dl-token.js
// takeCounter (a corrupt value counts as 0; the KV race — two
// requests in the same millisecond both passing — is accepted
// because the hourly cap bounds the damage). A KV error fails OPEN
// (the lookup below fails the same way, so the request 404s
// anyway); no KV binding fails open too. Exported for tests.
export async function opdsRateLimited(env, request) {
  const kv = env && env.RLIBOOK_KV;
  if (!kv) return false;
  const hour = new Date().toISOString().slice(0, 13); // YYYY-MM-DDTHH
  const key = "opl:" + clientIp(request) + ":" + hour;
  try {
    let cur = Number((await kv.get(key)) || "0");
    if (!Number.isFinite(cur) || cur < 0) cur = 0;
    if (cur >= OPDS_RATE_LIMIT_PER_HOUR) return true;
    await kv.put(key, String(cur + 1), { expirationTtl: 3600 });
    return false;
  } catch (e) {
    console.warn("[k] OPDS rate-limit check failed, allowing:", e && e.message);
    return false;
  }
}

/** Is this OPDS short code the owner's? (Owner exemption,
 *  2026-12-05.) Reads the code's own server-side record
 *  `op:<code>` -> { tg_id } and compares it with
 *  RLIBOOK_OWNER_ID. Only checked as a second chance AFTER the
 *  per-IP hourly rate limit already refused — so the guard still
 *  binds for everyone else, and the extra KV read happens only on
 *  an already-limited request. A code that resolves to nobody is
 *  never the owner. */
export async function isOwnerOpdsCode(env, code) {
  const kv = env && env.RLIBOOK_KV;
  if (!kv) return false;
  const ownerRaw = Number((env.RLIBOOK_OWNER_ID || env.OWNER_TG_ID) || 0);
  if (!Number.isSafeInteger(ownerRaw) || ownerRaw <= 0) return false;
  try {
    const rec = await kv.get("op:" + code, "json");
    const tg = rec && Number(rec.tg_id);
    return Number.isSafeInteger(tg) && tg > 0 && tg === ownerRaw;
  } catch {
    return false;
  }
}

/** The short code from the request: Pages passes it as
 *  params.code for [code].js; the pathname is the fallback (and
 *  what the tests use). Exported for tests. */
export function extractShortCode(url, params = {}) {
  if (params && typeof params.code === "string" && params.code) return params.code;
  const m = /^\/k\/([^/?#]+)/.exec(url.pathname || "");
  return m ? decodeURIComponent(m[1]) : "";
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "GET") {
    return new Response("method_not_allowed", {
      status: 405,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  const url = new URL(request.url);
  const code = extractShortCode(url, context.params || {});
  // OPDS short link (new <name><6 digits> or legacy "yous" + 4
  // digits): permanent, per-user, routed before the 16-char
  // download codes. Anything after the code is the fallback feed
  // path (served directly, no redirect); a bare /k/<code> 302s
  // to the personal OPDS root.
  if (OPDS_CODE_RE.test(code)) {
    if (await opdsRateLimited(env, request) && !(await isOwnerOpdsCode(env, code))) {
      return new Response("too_many_requests", {
        status: 429,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    }
    const fp = await resolveOpdsCode(env, code);
    if (!fp) return opdsNotFoundPage();
    const rest = url.pathname.slice(3 + code.length); // "" | "/" | "/telegram" | "/private" ...
    if (rest === "") {
      return new Response(null, {
        status: 302,
        headers: { location: "/opds/" + fp + "/", "cache-control": "no-store" },
      });
    }
    const segs = rest.split("/").filter((s) => s !== "");
    const opdsUrl = url.origin + "/opds/" + fp + (segs.length ? "/" + segs.join("/") : "/") + url.search;
    const fed = await opdsOnRequest({
      request: new Request(opdsUrl, { method: "GET", headers: request.headers }),
      env,
      params: { fp: [fp, ...segs] },
    });
    // Force no-store on the fallback feed: it is a personal feed
    // served under a shared short URL, so it must never be cached.
    const headers = new Headers(fed.headers);
    headers.set("cache-control", "no-store");
    return new Response(await fed.text(), { status: fed.status, headers });
  }
  if (!/^[A-Za-z0-9]{16}$/.test(code)) {
    return notFoundPage();
  }
  // Compression (Item 1, 2026-12-01): an entry carrying a chosen
  // DPI (stored by issueShortLink for a PDF/EPUB book) 302s to the
  // compressed route WITHOUT being consumed here — that route
  // consumes the code when it serves the bytes (or 302s to the
  // original on any /compress failure), so single-use still holds
  // at the serving point. A plain entry resolves + consumes
  // exactly as before.
  const peek = await resolveShortLink(env, code);
  if (peek && typeof peek.dpi === "number"
    && (peek.dpi === 150 || peek.dpi === 100 || peek.dpi === 72)
    && (peek.fmt === "pdf" || peek.fmt === "epub")) {
    return new Response(null, {
      status: 302,
      headers: { location: "/api/dl-compressed?c=" + code, "cache-control": "no-store" },
    });
  }
  const entry = await resolveAndConsumeShortLink(env, code);
  if (!entry) {
    return notFoundPage();
  }
  // Content gate (2026-12-23 audit): peek the target's head
  // before redirecting — a proven HTML/error page gets an
  // honest Arabic refusal instead of a corrupt download.
  // Fail-open on any peek problem (network, no format, Range
  // refused): the redirect then behaves exactly as before.
  // Our own /api/bot-dl target is already peek-validated there.
  const fmt = String(entry.fmt || "").toLowerCase();
  let targetPath = "";
  try { targetPath = new URL(entry.url).pathname; } catch { targetPath = ""; }
  if (fmt && targetPath !== "/api/bot-dl") {
    try {
      const peek = await fetch(entry.url, {
        headers: { Range: "bytes=0-1023", "User-Agent": "RliBook/1.0 (+https://rlibook.tech)" },
        redirect: "follow",
      });
      if (peek.ok && peek.body) {
        const reader = peek.body.getReader();
        const chunks = [];
        let len = 0;
        while (len < 1024) {
          const r = await reader.read();
          if (r.done) break;
          if (r.value && r.value.length) { chunks.push(r.value); len += r.value.length; }
        }
        try { await reader.cancel(); } catch { /* ignore */ }
        const head = new Uint8Array(len);
        { let at = 0; for (const c of chunks) { head.set(c, at); at += c.length; } }
        const ctype = peek.headers && peek.headers.get
          ? peek.headers.get("content-type") : null;
        if (len > 0 && !bookHeadOk(head, fmt, ctype)) {
          return new Response(
            "<!DOCTYPE html>\n<html lang=\"ar\" dir=\"rtl\">\n<head>\n"
            + "<meta charset=\"utf-8\">\n<title>ملف غير صالح — RliBook</title>\n"
            + "<style>body{font-family:system-ui,Tahoma,sans-serif;max-width:760px;"
            + "margin:0 auto;padding:1rem;line-height:1.7;color:#1c1c1c;background:#fdfdf8}"
            + "a{color:#0b5cad}</style>\n</head>\n<body>\n<h1>RliBook</h1>\n"
            + "<p>المصدر لم يعطنا ملف كتاب صالحاً (ردّ بصفحة ويب بدلاً من الملف)، "
            + "فلم نرسل لك ملفاً تالفاً. جرّب لاحقاً أو اختر نسخة أخرى من الكتاب.</p>\n"
            + "<p><a href=\"/\">← الرئيسية</a></p>\n</body></html>",
            {
              status: 502,
              headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
            },
          );
        }
      }
    } catch { /* fail open to the redirect below */ }
  }
  return new Response(null, {
    status: 302,
    headers: { location: entry.url, "cache-control": "no-store" },
  });
}
