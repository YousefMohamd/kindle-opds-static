// Tests for /api/private-dl (owner-only private OPDS download,
// 2026-12-15). Standalone: node functions/api/private-dl.test.mjs
import { onRequest } from "./private-dl.js";
import { makePrivateDlToken } from "./private-books.js";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${extra ? " — " + extra : ""}`); }
}

const KEY = "test_signing_key_0123456789abcdef";
const book = { title: "Dune", tg_handle: "kindlebooks", tg_post: "12345", format: "epub" };
const driveBook = { title: "Drive Book", drive_id: "DRIVEFILEID1234567890", format: "pdf" };

function kvWith(priv) {
  return {
    async get(k) {
      if (k === "priv:777") return priv;
      return null;
    },
  };
}
function envWith(priv, extra = {}) {
  return {
    RLIBOOK_KV: kvWith(priv),
    PROXY_BASE_URL: "https://proxy.example.test",
    PROXY_SIGNING_KEY: KEY,
    ...extra,
  };
}
const realFetch = globalThis.fetch;
let fetched = [];
globalThis.fetch = async (u) => {
  fetched.push(String(u));
  const bytes = String(u).includes("drive.google.com")
    ? new TextEncoder().encode("%PDF-1.7\nbook\n%%EOF")
    : new Uint8Array([0x50, 0x4b, 3, 4, 1, 2, 0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  return new Response(bytes, {
    status: 200, headers: { "content-length": String(bytes.length) },
  });
};

async function call(env, token, qs = "") {
  return onRequest({
    request: new Request(`https://rlibook.tech/api/private-dl?t=${encodeURIComponent(token)}${qs}`),
    env,
  });
}

{
  const tok = await makePrivateDlToken(envWith([book]), 777, book);
  fetched = [];
  const ok = await call(envWith([book]), tok);
  check("owner token + book in priv -> 200 streamed bytes",
    ok.status === 200 && (await ok.arrayBuffer()).byteLength === 28);
  check("upstream is the signed proxy URL (handle only server-side)",
    fetched.length === 1 && fetched[0].startsWith("https://proxy.example.test/dl?h=kindlebooks&p=12345"));

  const removed = await call(envWith([]), tok);
  check("book removed from private set -> 404, no fetch",
    removed.status === 404 && fetched.length === 1);

  const otherTok = await makePrivateDlToken(envWith([book]), 888, book);
  const other = await call(envWith([book]), otherTok);
  check("token bound to another owner -> 404 (priv:888 empty)",
    other.status === 404);

  const expired = await makePrivateDlToken(envWith([book]), 777, book,
    Math.floor(Date.now() / 1000) - 3600);
  check("expired token -> 403", (await call(envWith([book]), expired)).status === 403);
  check("garbage token -> 403", (await call(envWith([book]), "v1.x.y")).status === 403);
  check("no signing key -> 503",
    (await call({ RLIBOOK_KV: kvWith([book]) }, tok)).status === 503);

  const dtok = await makePrivateDlToken(envWith([driveBook]), 777, driveBook);
  fetched = [];
  const dok = await call(envWith([driveBook]), dtok);
  check("drive private book -> 200 via uc server-side",
    dok.status === 200 && fetched[0].includes("drive.google.com/uc?id=DRIVEFILEID1234567890"));
  check("drive response leaks no Drive id in headers",
    !JSON.stringify([...dok.headers.entries()]).includes("DRIVEFILEID"));
}

globalThis.fetch = realFetch;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
