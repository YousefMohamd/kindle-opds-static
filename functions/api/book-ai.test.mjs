// Test for POST /api/book-ai (book-linked AI, 2026-12-15).
// Standalone: node functions/api/book-ai.test.mjs
import { validateBookAiBody, onRequestPost } from "./book-ai.js";
import { bookAiSection } from "../book.js";

let pass = 0, fail = 0;
const check = (name, cond) => {
  if (cond) { pass++; } else { fail++; console.log("FAIL", name); }
};

// Button section carries the catalog identity, escaped.
const section = bookAiSection({
  title: 'ميرامار "طبعة"',
  author: "نجيب محفوظ",
  library: "المكتبة الإلكترونية",
  formats: ["EPUB", "PDF"],
  size: "2.7 MB",
});
check("button label", section.includes("حول الكتاب ⓘ") && !section.includes("✨"));
check("purpose line", section.includes("فوائد الكتاب") && section.includes("ما ستستفيده منه"));
check("identity in data attrs",
  section.includes('data-author="نجيب محفوظ"')
  && section.includes('data-formats="EPUB,PDF"')
  && section.includes('data-size="2.7 MB"'));
check("title escaped", section.includes("&quot;طبعة&quot;"));
check("follow-up input", section.includes("book-ai-q"));

// Validation.
check("title required", validateBookAiBody({}) === null);
check("non-object rejected", validateBookAiBody("x") === null);
const clean = validateBookAiBody({
  title: " ميرامار ", author: "نجيب محفوظ",
  formats: ["EPUB", 5, "PDF"], question: "من البطل؟", lang: "xx",
});
check("cleaned", clean.title === "ميرامار"
  && clean.formats.join() === "EPUB,PDF" && clean.lang === "ar");

// Endpoint: no secret -> 503, bad body -> 400, forward ok -> answer.
const req = (body) => new Request("https://rlibook.tech/api/book-ai", {
  method: "POST",
  headers: { "content-type": "application/json", "cf-connecting-ip": "1.2.3.4" },
  body: JSON.stringify(body),
});
let res = await onRequestPost({ request: req({ title: "ميرامار" }), env: {} });
check("no secret 503", res.status === 503);

res = await onRequestPost({
  request: req({}), env: { DL_TOKEN_SERVICE_KEY: "k" },
});
check("bad body 400", res.status === 400);

const realFetch = globalThis.fetch;
let seenAuth = "";
globalThis.fetch = async (url, opts) => {
  seenAuth = opts.headers.authorization;
  return new Response(JSON.stringify({ ok: true, answer: "إجابة" }), {
    status: 200, headers: { "content-type": "application/json" },
  });
};
res = await onRequestPost({
  request: req({ title: "ميرامار", author: "نجيب محفوظ" }),
  env: { DL_TOKEN_SERVICE_KEY: "k" },
});
const data = await res.json();
check("forward ok", res.status === 200 && data.ok && data.answer === "إجابة");
check("service auth sent", seenAuth === "Bearer k");
globalThis.fetch = realFetch;

console.log(`book-ai: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
