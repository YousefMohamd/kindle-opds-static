// Cloudflare Pages Function: newest-books page (RliBook).
// Route: GET /new
//
//   GET /new
//     -> 200 text/html — the newest 30 books added to the catalog:
//        title, author, source (as TEXT under the book info), format,
//        post date, and a "أرسل لميل قارئي" send button (the button
//        is the send action, via the bot deep link
//        https://t.me/RliBook_bot?start=send_<handle>_<post>, so the
//        send falls under the bot's limits — heavy-action bucket
//        3/hour, fingerprint — instead of calling
//        /api/send-to-kindle directly, which has no bot limits).
//        No JavaScript, minimal CSS, tiny page — built for the
//        Kindle experimental browser. Same style as functions/book.js
//        (its botSendLink, same deep link).
//
// Flagged books: a 🚩 flag, NO send button, NO
// reading on the website — with a one-line explanation that the book
// can be reached via Telegram (the bot). The flag lives in KV as
// flag:<handle>:<post_id>, the same denylist functions/api/tg-search.js
// uses: one KV get per shown book, in parallel, after slicing to the
// page limit (at most `limit`, max 50, reads per page view). KV has no
// batch get, so this is the cleanest check inside a Function — the
// cost is the reads themselves (free tier: 100k KV reads/day, so a
// page view costs up to 50 of them; ~3,300 /new views/day of headroom
// at the default limit of 30). If the KV binding is missing, or a
// book's URL does not parse to a public t.me post, the book reports
// unflagged — the honest v1 limit, same as tg-search. A cheaper
// future step is to bake the flag into newest.json at build time
// (the builder already knows the denylist); until then this is it.
//
// Data: the static file /telegram/newest.json — newest 30 books,
// generated at publish time by telegram/tbi/newest.py (a full scan of
// the Telegram shards, sorted by post date; ~5.5 KB). The Function
// fetches ONLY that tiny file, never a shard.
//
// Why not the shards directly: each shard is ~19 MiB (64 MiB total),
// grouped by source and newest-first only WITHIN a source, so the
// global newest books are scattered through them; a Function cannot
// fetch + parse one (CDN ignores Range, ~10 ms CPU on the free tier —
// see functions/api/tg-search.js). The OPDS search indexes carry no
// date at all. The daily manifest (/telegram/index.json) has totals
// and per-source post IDs, but no titles or dates.
//
// Live additions: when the real-time sync writer is deployed it
// writes new books to the RLIBOOK_KV key "live:additions" (see
// telegram/tbi/live.py — newest first, capped at 500). If that KV
// binding exists AND the key has books, they are prepended (they are
// newer than the last daily publish). The writer is NOT deployed yet
// (2026-11-12), so today the key is empty/absent and the page is
// exactly the static file. A missing KV binding is not an error.
//
// Honesty: when newest.json is missing (not yet published) AND there
// are no live books, the page says so plainly and links to
// /telegram/ and /book instead of inventing a list.
//
// The books here are Telegram-catalog books, NOT the five OPDS
// libraries — so they do NOT link to /book?q= (that page would return
// its no-match page). Each book links to its Telegram source post,
// and the page says the bot can send it to the Kindle.
//
// Free-tier friendly: one ~5.5 KB static fetch + at most one KV get.
// No D1, no catalog fetch, no heavy work.

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 50;
const LIVE_KEY = "live:additions";

// The one line under the heading: the dictionary is a file and
// cannot update itself — the bot sends a new copy automatically,
// and this page always holds the newest books.
const WEEKLY_NOTICE = "القاموس ملف لا يحدّث نفسه — البوت يرسل النسخة الجديدة تلقائياً، وهذه الصفحة فيها أحدث الكتب دائماً";

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// A newest.json book: {title, author, source, format, date, url}.
function normStatic(b) {
  if (!b || typeof b.title !== "string" || !b.title.trim()) return null;
  return {
    title: b.title.trim(),
    author: (b.author || "").trim(),
    source: (b.source || "").trim(),
    format: String(b.format || "").trim().toUpperCase(),
    date: String(b.date || "").slice(0, 10),
    url: (b.url || "").trim(),
  };
}

// A live:additions LiveBook: {title, author, source, format, date,
// added_at, url, ...} — same shape after normalizing the date.
function normLive(b) {
  const n = normStatic(b);
  if (!n) return null;
  if (!n.date && b.added_at) n.date = String(b.added_at).slice(0, 10);
  return n;
}

// Bot Worker origin (same constant as functions/api/convert-book.js
// and functions/api/tg-send.js).
const WORKER_BASE = "https://rlibook-bot.mohamedyou1357.workers.dev";

// Read live additions from the bot Worker's /api/live-state
// endpoint (public GET, v4.8.57 — the two live keys moved from KV
// to the bot's Durable Object after KV's 1,000-writes/day cap broke
// the realtime runs). Falls back to the legacy KV copy (optional
// binding) while the DO has no value yet — the migration window
// only. Empty when both are missing, malformed, or unreachable.
async function readLive(env) {
  const raw = await readLiveRaw(env);
  if (!raw) return [];
  try {
    const data = JSON.parse(raw);
    const list = data && Array.isArray(data.books) ? data.books : [];
    const out = [];
    for (const b of list) {
      const n = normLive(b);
      if (n) out.push(n);
    }
    return out;
  } catch (e) {
    return [];
  }
}

async function readLiveRaw(env) {
  try {
    const res = await fetch(
      WORKER_BASE + "/api/live-state?key=" + encodeURIComponent(LIVE_KEY),
    );
    if (res.ok) return await res.text();
  } catch (e) {
    // Endpoint unreachable -> fall through to the KV copy.
  }
  const kv = env && env.RLIBOOK_KV;
  if (!kv || typeof kv.get !== "function") return null;
  try {
    return await kv.get(LIVE_KEY);
  } catch (e) {
    return null;
  }
}

// Parse a t.me post URL into { handle, postId } for the Telegram send
// path and the flag check. Private-group links (https://t.me/c/...) return
// null: "c" is not a public handle. Exported for tests.
export function parseTelegramPostUrl(url) {
  const m = /^https?:\/\/t\.me\/([^/?#]+)\/(\d+)/.exec(url || "");
  if (!m || m[1] === "c") return null;
  return { handle: m[1].toLowerCase(), postId: Number(m[2]) };
}

// Formats the email endpoint accepts (Send-to-Kindle's list).
export const TG_SENDABLE_FORMATS = new Set(["epub", "pdf", "doc", "docx", "txt"]);

export const BOT_LINK = "https://t.me/RliBook_bot";

/** The send URL for one newest book, or null when it cannot be sent
 *  from the website (flagged, private-group link, no usable format, or
 *  a non-sendable format). The URL is the bot deep link
 *  https://t.me/RliBook_bot?start=send_<handle>_<post> — the same
 *  botSendLink pattern functions/book.js uses for the book page, so
 *  the send runs under the bot's limits (heavy-action bucket,
 *  fingerprint via the bot's own lookup) instead of calling
 *  /api/send-to-kindle directly. No fingerprint rides on the link:
 *  the bot identifies the user in Telegram itself. Exported for
 *  tests. */
export function telegramSendUrl(b) {
  if (!b || b.flagged) return null;
  const post = parseTelegramPostUrl(b.url);
  if (!post) return null;
  const fmt = String(b.format || "").trim().toLowerCase();
  if (!TG_SENDABLE_FORMATS.has(fmt)) return null;
  return BOT_LINK + "?start=send_" + post.handle + "_" + post.postId;
}

// Flag check against the shared KV denylist (same as
// functions/api/tg-search.js and dl-token.js): a KV key
// `flag:<handle>:<post_id>` means flagged. isReported reads the flag
// ledger the same way (final badge scheme 2026-12-01 ~20:19: plain
// 🚩 = user-reported, ► = system/moderation flag) — called only for
// flagged books, so unflagged books cost no extra KV read.
async function isReported(env, url) {
  const kv = env && env.RLIBOOK_KV;
  if (!kv || typeof kv.get !== "function") return false;
  const parsed = parseTelegramPostUrl(url);
  if (!parsed) return false;
  try {
    const raw = await kv.get(`flag:ledger:${parsed.handle}:${parsed.postId}`);
    if (!raw) return false;
    const entry = JSON.parse(raw);
    return !!(
      entry && entry.action === "flag" &&
      typeof entry.source === "string" && entry.source.startsWith("report:")
    );
  } catch (e) {
    return false;
  }
}

async function isFlagged(env, url) {
  const kv = env && env.RLIBOOK_KV;
  if (!kv || typeof kv.get !== "function") return false;
  const parsed = parseTelegramPostUrl(url);
  if (!parsed) return false;
  try {
    const v = await kv.get(`flag:${parsed.handle}:${parsed.postId}`);
    return v !== null && v !== undefined;
  } catch (e) {
    return false;
  }
}

// Owner-hidden sources/books (2026-12-25): the bot writes the
// flags:all blob { hidden: ["handle:postId"], hiddenSources:
// ["handle"] } in KV whenever the owner hides a source in the
// monitor. /new must honor it like tg-search does, or a hidden
// source's newest books keep showing here. One KV get per page
// view. Books whose source/url were stripped at publish time
// (source-hiding: newest.json carries "" for both) cannot be
// matched to a handle here — those leave the page only when the
// static file regenerates without them; live additions and any
// book still carrying a handle/url are filtered immediately.
export async function readHidden(env) {
  const empty = { hidden: new Set(), hiddenSources: new Set() };
  const kv = env && env.RLIBOOK_KV;
  if (!kv || typeof kv.get !== "function") return empty;
  try {
    const raw = await kv.get("flags:all");
    if (!raw) return empty;
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object") return empty;
    const hidden = new Set();
    for (const e of Array.isArray(value.hidden) ? value.hidden : []) {
      if (typeof e === "string") hidden.add(e.trim().toLowerCase());
    }
    const hiddenSources = new Set();
    for (const e of Array.isArray(value.hiddenSources) ? value.hiddenSources : []) {
      if (typeof e !== "string") continue;
      const h = e.trim().replace(/^@+/, "").toLowerCase();
      if (/^[a-z0-9_-]{1,64}$/.test(h)) hiddenSources.add(h);
    }
    return { hidden, hiddenSources };
  } catch (e) {
    return empty;
  }
}

export function isHiddenNewest(b, hiddenState) {
  if (!b || !hiddenState) return false;
  const post = parseTelegramPostUrl(b.url);
  const handle = (post && post.handle)
    || String(b.source || "").trim().replace(/^@+/, "").toLowerCase();
  if (handle && hiddenState.hiddenSources.has(handle)) return true;
  if (post && hiddenState.hidden.has(post.handle + ":" + post.postId)) return true;
  return false;
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const limitRaw = parseInt(url.searchParams.get("limit") || "", 10);
  const limit = Number.isFinite(limitRaw)
    ? Math.max(1, Math.min(MAX_LIMIT, limitRaw))
    : DEFAULT_LIMIT;

  const head = (title) => "<!DOCTYPE html>\n<html lang=\"ar\" dir=\"rtl\">\n<head>\n"
    + "<meta charset=\"utf-8\">\n"
    + "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n"
    + "<title>" + esc(title) + " — RliBook</title>\n"
    + "<style>body{font-family:system-ui,Tahoma,sans-serif;max-width:760px;"
    + "margin:0 auto;padding:1rem;line-height:1.7;color:#1c1c1c;background:#fdfdf8}"
    + "h1{font-size:1.4rem;margin-bottom:.2rem}h2{font-size:1.1rem;margin:.6rem 0 .2rem}"
    + "a{color:#0b5cad}.btn{display:inline-block;padding:.5rem 1rem;margin:.3rem 0;"
    + "border-radius:6px;background:#0b5cad;color:#fff;text-decoration:none;font-weight:600}"
    + ".card{border:1px solid #ccc;border-radius:8px;background:#fff;padding:.8rem 1rem;margin:.8rem 0}"
    + ".note{color:#555;font-size:.9rem}</style>\n</head>\n<body>\n"
    + "<h1>RliBook</h1>\n";

  const foot = "<p class=\"note\"><a href=\"/\">الرئيسية</a> · "
    + "<a href=\"/book\">بحث</a> · "
    + "<a href=\"/telegram/\">فهرس تيليجرام</a> · "
    + "<a href=\"https://t.me/RliBook_bot\">البوت @RliBook_bot</a></p>\n"
    + "</body></html>";

  // 1. Static newest file (the real source today).
  let books = [];
  let generatedAt = "";
  try {
    const res = await fetch(new URL("/telegram/newest.json", url.origin).toString(),
      { headers: { accept: "application/json" } });
    if (res.ok) {
      const data = await res.json();
      if (data && Array.isArray(data.books)) {
        for (const b of data.books) {
          const n = normStatic(b);
          if (n) books.push(n);
        }
      }
      if (data && typeof data.generated_at === "string") generatedAt = data.generated_at;
    }
  } catch (e) {
    // Fetch failure -> fall through to the live list / honest fallback.
    books = [];
  }

  // 2. Live additions (from the bot's live state; empty until the
  // first realtime run after the DO move).
  const live = await readLive(env);
  if (live.length > 0) {
    const seen = new Set(books.map((b) => b.url).filter(Boolean));
    const merged = [];
    for (const b of live) {
      if (b.url && seen.has(b.url)) continue;
      seen.add(b.url);
      merged.push(b);
    }
    books = merged.concat(books);
  }
  // 2b. Owner-hidden filter BEFORE slicing, so hiding a source
  // never leaves a hole or shows its books (see readHidden).
  const hiddenState = await readHidden(env);
  if (hiddenState.hidden.size > 0 || hiddenState.hiddenSources.size > 0) {
    books = books.filter((b) => !isHiddenNewest(b, hiddenState));
  }
  books = books.slice(0, limit);

  // 3. Flag check (website rule): one parallel KV get per shown book
  // against the flag:<handle>:<post_id> denylist. Books whose URL
  // does not parse to a public t.me post cannot be flagged this way
  // and report unflagged. Missing KV binding -> all unflagged.
  const flagged = await Promise.all(books.map((b) => isFlagged(env, b.url)));

  const headers = {
    "content-type": "text/html; charset=utf-8",
    // Regenerated daily; live additions (when they exist) are at most
    // a few minutes stale behind this cache.
    "cache-control": "public, max-age=300, must-revalidate",
  };

  if (books.length === 0) {
    const body = head("أحدث الكتب")
      + "<h2>أحدث الكتب</h2>\n"
      + "<p>" + esc(WEEKLY_NOTICE) + "</p>\n"
      + "<p>قائمة أحدث الكتب لم تُنشر بعد — تُبنى مع كل تحديث أسبوعي "
      + "للقاموس، وستظهر هنا فور نشرها.</p>\n"
      + "<p>إلى ذلك الحين: <a href=\"/telegram/\">فهرس تيليجرام</a> "
      + "فيه كل الكتب، و<a href=\"/book\">البحث</a> يبحث في المكتبات الخمس.</p>\n"
      + foot;
    return new Response(body, { headers });
  }

  let body = head("أحدث الكتب")
    + "<h2>أحدث الكتب</h2>\n"
    + "<p>" + esc(WEEKLY_NOTICE) + "</p>\n"
    + "<p>أحدث " + books.length + " كتاب أُضيفت إلى الكتالوج"
    + (generatedAt ? " — آخر تحديث " + esc(generatedAt.slice(0, 10)) : "")
    + ":</p>\n";
  for (let i = 0; i < books.length; i++) {
    const b = books[i];
    const isFlag = flagged[i] === true;
    // Reported-ness is read only for flagged books (one ledger get).
    const isRep = isFlag ? await isReported(env, b.url) : false;
    const flagBadge = isFlag ? (isRep ? "🚩" : "►") : "";
    body += "<div class=\"card\"><h2>" + esc(b.title) + "</h2>\n";
    if (b.author) body += "<p>المؤلف: " + esc(b.author) + "</p>\n";
    const meta = [b.format, b.date].filter(Boolean).join(" · ");
    if (meta || isFlag) {
      body += "<p>" + esc(meta) + (isFlag ? (meta ? " · " : "") + flagBadge : "") + "</p>\n";
    }
    if (b.source) body += "<p>المصدر: " + esc(b.source) + "</p>\n";
    if (isFlag) {
      body += "<p class=\"note\">" + flagBadge + " هذا الكتاب عليه علامة — الموقع لا يتيح تحميله أو إرساله. "
        + "للوصول إليه، اطلبه من قناة النشر عبر بوت تليجرام "
        + "<a href=\"https://t.me/RliBook_bot\">@RliBook_bot</a>.</p>\n";
    } else {
      const sendUrl = telegramSendUrl(b);
      if (sendUrl) {
        body += "<p><a class=\"btn\" href=\"" + sendUrl + "\">أرسل لميل قارئي</a></p>\n";
      } else {
        body += "<p class=\"note\">لا يمكن إرسال هذا الكتاب من الموقع — "
          + "اطلبه من البوت "
          + "<a href=\"https://t.me/RliBook_bot\">@RliBook_bot</a>.</p>\n";
      }
    }
    body += "</div>\n";
  }
  body += "<p class=\"note\">زر «أرسل لميل قارئي» يفتح البوت، والبوت يرسل الكتاب إلى بريد جهازك (بحد البوت اليومي). الكتب التي عليها علامة (► أو 🚩) تُطلب من البوت.</p>\n"
    + foot;
  return new Response(body, { headers });
}
