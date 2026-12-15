// Cloudflare Pages Function: book-linked AI (2026-12-15).
// Route: POST /api/book-ai {title, author, library, formats, size,
// question, lang} -> {ok:true, answer}
//
// The AI provider keys live only in the bot Worker; this function
// rate-limits per visitor IP (KV counter, fail-open without the
// binding) and forwards the selected book's catalog identity +
// question to the bot's service endpoint with the shared
// DL_TOKEN_SERVICE_KEY. The bot identifies the book from the
// catalog record, feeds external facts, answers spoiler-free and
// says "I don't know" instead of inventing.

const BOT_BOOK_AI_URL =
  "https://rlibook-bot.mohamedyou1357.workers.dev/api/book-ai";
export const BOOK_AI_DAILY_PER_IP = 15;
export const BOOK_AI_GLOBAL_DAILY = 500;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

const str = (v, max) =>
  typeof v === "string" ? v.trim().slice(0, max) : "";

export function validateBookAiBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const title = str(body.title, 300);
  if (!title) return null;
  return {
    title,
    author: str(body.author, 200),
    library: str(body.library, 200),
    formats: Array.isArray(body.formats)
      ? body.formats
          .filter((f) => typeof f === "string")
          .map((f) => f.slice(0, 10))
          .slice(0, 6)
      : [],
    size: str(body.size, 40),
    question: str(body.question, 1000),
    lang: ["ar", "en", "es", "fr", "zh", "hi"].includes(str(body.lang, 5))
      ? str(body.lang, 5)
      : "ar",
  };
}

/** KV daily counter: returns true when over the cap. Fail-open. */
async function overCap(kv, key, cap) {
  if (!kv) return false;
  try {
    const used = Number((await kv.get(key)) || 0);
    if (used >= cap) return true;
    await kv.put(key, String(used + 1), { expirationTtl: 2 * 86400 });
    return false;
  } catch {
    return false;
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const secret = env.DL_TOKEN_SERVICE_KEY || "";
  if (!secret) return json({ ok: false, error: "not configured" }, 503);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "body is not JSON" }, 400);
  }
  const clean = validateBookAiBody(body);
  if (!clean) return json({ ok: false, error: "title required" }, 400);

  const day = new Date().toISOString().slice(0, 10);
  const ip =
    request.headers.get("cf-connecting-ip") ||
    request.headers.get("x-forwarded-for") ||
    "unknown";
  if (await overCap(env.RLIBOOK_KV, `bookai:ip:${day}:${ip}`, BOOK_AI_DAILY_PER_IP)) {
    return json({ ok: false, error: "daily limit" }, 429);
  }
  if (await overCap(env.RLIBOOK_KV, `bookai:global:${day}`, BOOK_AI_GLOBAL_DAILY)) {
    return json({ ok: false, error: "daily limit" }, 429);
  }

  let res;
  try {
    res = await fetch(BOT_BOOK_AI_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify(clean),
    });
  } catch {
    return json({ ok: false, error: "upstream unavailable" }, 502);
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* fall through */
  }
  if (!res.ok || !data || data.ok !== true) {
    return json(
      { ok: false, error: (data && data.error) || "upstream error" },
      res.status === 429 ? 429 : 502,
    );
  }
  return json({ ok: true, answer: String(data.answer || "") });
}
