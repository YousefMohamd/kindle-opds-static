// Opaque stable book reference (2026-12-15): website book links
// carry ?b=<code> instead of lib=tg&h=<channel>&p=<post>, so sharing
// or bookmarking a book link never reveals its source channel.
// The code is a reversible scramble of the D1 books.id (multiplicative
// bijection mod 2^32 + checksum char): stable forever, no storage,
// no expiry — unlike the 24h dlp proxy token. It is obfuscation of
// the source, not access control: delivery gates (limits, hidden,
// private-library visibility) still run downstream exactly as before.
const MULT = 2654435761; // odd => bijective mod 2^32
const MULT_INV = 244002641; // MULT * MULT_INV === 1 (mod 2^32)
const B36 = "0123456789abcdefghijklmnopqrstuvwxyz";

export function encodeBookRef(id) {
  const n = Number(id);
  if (!Number.isSafeInteger(n) || n < 1) return null;
  const scrambled = Math.imul(n, MULT) >>> 0;
  const body = scrambled.toString(36).padStart(7, "0");
  return "r" + body + B36[(n * 7 + 13) % 36];
}

export function decodeBookRef(code) {
  const m = /^r([0-9a-z]{7})([0-9a-z])$/.exec(String(code || "").trim().toLowerCase());
  if (!m) return null;
  const scrambled = parseInt(m[1], 36);
  if (!Number.isSafeInteger(scrambled) || scrambled > 0xffffffff) return null;
  const id = Math.imul(scrambled, MULT_INV) >>> 0;
  if (id < 1 || B36[(id * 7 + 13) % 36] !== m[2]) return null;
  // Round-trip guard: rejects non-canonical paddings.
  return encodeBookRef(id) === "r" + m[1] + m[2] ? id : null;
}

/** Resolve ?b=<code> to classic delivery params via D1, or null.
 *  Returns URLSearchParams-shaped plain object {lib,h,p} / {lib,id}
 *  plus title/fmt defaults from the row. */
export async function resolveBookRef(env, code) {
  const id = decodeBookRef(code);
  const db = env && env.TG_D1;
  if (!id || !db || typeof db.prepare !== "function") return null;
  let row;
  try {
    row = await db.prepare(
      "SELECT id, title, ext, url, kind FROM books WHERE id = ? LIMIT 1",
    ).bind(id).first();
  } catch { return null; }
  if (!row || !row.url) return null;
  const url = String(row.url);
  const title = String(row.title || "").slice(0, 200);
  const fmt = String(row.ext || "").trim().toLowerCase();
  const drive = /drive\.google\.com\/file\/d\/([A-Za-z0-9_-]{10,80})/.exec(url);
  if (drive) return { lib: "drive", id: drive[1], title, fmt };
  const tg = /^https?:\/\/t\.me\/([A-Za-z0-9_]{3,64})\/(\d{1,10})/i.exec(url);
  if (tg) return { lib: "tg", h: tg[1].toLowerCase(), p: tg[2], title, fmt };
  return null;
}

/** Legacy ?h=&p= (or lib=drive&id=) -> opaque code, via D1 url lookup.
 *  Used to 302 old shared links to the b= form. Null when unknown —
 *  caller then serves the legacy link as before (never breaks it). */
export async function legacyBookRef(env, params) {
  const db = env && env.TG_D1;
  if (!db || typeof db.prepare !== "function") return null;
  const h = (params.get("h") || "").trim().replace(/^@+/, "").toLowerCase();
  const p = (params.get("p") || "").trim();
  const lib = (params.get("lib") || "").trim().toLowerCase();
  const id = (params.get("id") || "").trim();
  let url = null;
  if (/^[a-z0-9_]{3,64}$/.test(h) && /^\d{1,10}$/.test(p)) url = `https://t.me/${h}/${p}`;
  else if (lib === "drive" && /^[A-Za-z0-9_-]{10,80}$/.test(id)) {
    url = `https://drive.google.com/file/d/${id}/view`;
  }
  if (!url) return null;
  try {
    const row = await db.prepare(
      "SELECT id FROM books WHERE url = ? COLLATE NOCASE LIMIT 1",
    ).bind(url).first();
    return row ? encodeBookRef(row.id) : null;
  } catch { return null; }
}

/** If the request URL is a legacy h=/drive-id book link, return a 302
 *  Response to the same path with ?b=<code> (other params preserved);
 *  otherwise null. */
export async function legacyBookRefRedirect(env, url) {
  if (url.searchParams.get("b") || url.searchParams.get("dlp")) return null;
  const code = await legacyBookRef(env, url.searchParams);
  if (!code) return null;
  const out = new URL(url.toString());
  for (const k of ["lib", "h", "p", "id"]) out.searchParams.delete(k);
  out.searchParams.set("b", code);
  return new Response(null, { status: 302, headers: { location: out.toString(), "cache-control": "no-store" } });
}
