// Cloudflare Pages Function: website users — Google login + Drive link (RliBook, item 6).
// Routes: GET /api/google-auth?step=start | callback | signout
//
//   GET /api/google-auth?step=start
//     -> 302 to Google's OAuth consent screen (openid + email + profile
//        + drive.file — the app may only touch the files IT creates,
//        never the user's whole Drive). `state` is a signed payload
//        (nonce + next + 30-min expiry, HMAC with the client secret)
//        bound to this browser by an HttpOnly nonce cookie (CSRF
//        guard). It is NOT read back from KV: KV is eventually
//        consistent, so a callback landing on another edge within
//        the propagation window missed the just-written state and
//        real sign-ins died with "bad or expired sign-in state"
//        (seen live 2026-12-14). A KV copy is still written as a
//        legacy fallback for flows started before this change.
//   GET /api/google-auth?step=callback&code=...&state=...
//     -> exchanges the code for tokens (server-side, client secret),
//        reads the Google profile (sub / email / name), creates the
//        user's "RliBook" folder in THEIR Drive, stores the linkage in
//        KV (web_user:<sub> = { email, name, folder_id, refresh_token }),
//        mints a session (web_session:<token> -> sub, 30-day TTL),
//        sets the rlb_web cookie, and 302s to /drive/.
//   GET /api/google-auth?step=signout
//     -> deletes the session, clears the cookie, 302s to /drive/.
//
// The folder IS the user's database (item 6): books they send land in
// it via /api/my-drive, and the folder's contents are their library.
// A refresh token is stored because Drive calls happen later, when the
// user is not in the OAuth flow — the access token is re-minted from
// it on each call (see my-drive.js). Refresh tokens live in KV only
// (server-side, never in a cookie, never in the repo, never logged).
//
// Env (Pages dashboard -> Settings -> Functions):
//   RLIBOOK_KV (required — state tokens, user linkages, sessions)
//   GOOGLE_CLIENT_ID (var, required — the public OAuth client id;
//     the same value goes in site/drive/config.js for the GIS button)
//   GOOGLE_CLIENT_SECRET (secret, required — code exchange only)
//   GOOGLE_OAUTH_REDIRECT (var, optional — defaults to the canonical
//     https://rlibook.tech/api/google-auth?step=callback, the URI
//     registered in the OAuth client; set it only if the client was
//     registered with a different redirect URI). The default is PINNED
//     to the canonical origin, never derived from the request origin:
//     www.rlibook.tech / pages.dev requests otherwise send an
//     unregistered redirect_uri and Google answers
//     Error 400 redirect_uri_mismatch (seen live 2026-12-14).

import SITE from "../../site/assets/site-config.js";

const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const OAUTH_SCOPES = ["openid", "email", "profile", DRIVE_FILE_SCOPE].join(" ");
const FOLDER_NAME = "RliBook";
const SESSION_TTL_SECONDS = 30 * 24 * 3600;
// 30 min: account chooser + consent + Drive explanation can take a
// while, especially first time; the old 10-min KV TTL expired under
// real users mid-flow.
const STATE_TTL_SECONDS = 1800;
const STATE_COOKIE = "rlb_oauth_nonce";

function randomHex(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function redirect(location, cookie) {
  const headers = new Headers({ location, "cache-control": "no-store" });
  const cookies = Array.isArray(cookie) ? cookie : cookie ? [cookie] : [];
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(null, { status: 302, headers });
}

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str) {
  const s = String(str).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(s + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return new Uint8Array(sig);
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// Signed state: "<b64url payload>.<b64url HMAC>". Payload carries the
// nonce (bound to the browser by cookie), the landing path and the
// expiry — verification needs no KV read, so edge propagation delay
// can no longer kill a real callback.
async function mintState(secret, nextPath) {
  const nonce = randomHex(16);
  const payload = b64url(
    new TextEncoder().encode(
      JSON.stringify({ n: nonce, next: nextPath, exp: Math.floor(Date.now() / 1000) + STATE_TTL_SECONDS }),
    ),
  );
  const sig = b64url(await hmac(secret, payload));
  return { state: payload + "." + sig, nonce };
}

async function verifyState(secret, state, cookieNonce) {
  const dot = String(state).lastIndexOf(".");
  if (dot <= 0) return null;
  const payload = state.slice(0, dot);
  let given;
  try {
    given = b64urlDecode(state.slice(dot + 1));
  } catch (e) {
    return null;
  }
  const expected = await hmac(secret, payload);
  if (!timingSafeEqual(given, expected)) return null;
  let data;
  try {
    data = JSON.parse(new TextDecoder().decode(b64urlDecode(payload)));
  } catch (e) {
    return null;
  }
  if (!data || typeof data.n !== "string") return null;
  if (typeof data.exp !== "number" || data.exp < Math.floor(Date.now() / 1000)) return null;
  // The nonce cookie binds the flow to the browser that started it
  // (login-CSRF guard). Start is canonicalized to SITE.ORIGIN below,
  // so the cookie is always set on the same host the callback hits.
  if (!cookieNonce || cookieNonce !== data.n) return null;
  return data;
}

function stateCookie(nonce) {
  return `${STATE_COOKIE}=${nonce}; Path=/; Max-Age=${STATE_TTL_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
}

function clearStateCookie() {
  return `${STATE_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

function sessionCookie(token) {
  return `rlb_web=${token}; Path=/; Max-Age=${SESSION_TTL_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
}

// Where to land after sign-in: only same-site paths we know, never an
// open redirect. The reader starts the flow with next=/site/reader/
// so the user returns to the page they left (before this, callback
// always landed on /drive/ and the reader still looked signed out).
const NEXT_ALLOW = ["/site/reader/", "/drive/", "/"];
function safeNext(v) {
  const n = String(v || "").trim();
  return NEXT_ALLOW.includes(n) ? n : "/drive/";
}

function clearSessionCookie() {
  return "rlb_web=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax";
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const step = url.searchParams.get("step") || "start";
  const kv = env && env.RLIBOOK_KV;
  const fetchImpl = (env && env.__fetch) || fetch;

  if (step === "signout") {
    const cookies = parseCookies(request.headers.get("cookie"));
    const token = cookies.rlb_web || "";
    if (kv && token) {
      try {
        await kv.delete("web_session:" + token);
      } catch (e) {
        /* sign-out still clears the cookie */
      }
    }
    return redirect(safeNext(url.searchParams.get("next")), clearSessionCookie());
  }

  if (!kv || typeof kv.get !== "function") {
    return json({ ok: false, error: "account service unavailable (RLIBOOK_KV not bound)" }, 503);
  }
  const clientId = ((env && env.GOOGLE_CLIENT_ID) || "").trim();
  const clientSecret = ((env && env.GOOGLE_CLIENT_SECRET) || "").trim();
  if (!clientId || !clientSecret) {
    return json(
      { ok: false, error: "Google login is not set up yet (OAuth client not configured)" },
      503,
    );
  }
  const redirectUri =
    ((env && env.GOOGLE_OAUTH_REDIRECT) || "").trim() ||
    SITE.ORIGIN + "/api/google-auth?step=callback";

  if (step === "start") {
    const nextPath = safeNext(url.searchParams.get("next"));
    // Canonicalize the start onto SITE.ORIGIN: the nonce cookie must
    // be set on the same host the registered redirect_uri lands on,
    // or www/pages.dev starts would never present it at callback.
    if (url.origin !== SITE.ORIGIN) {
      return redirect(
        SITE.ORIGIN + "/api/google-auth?step=start&next=" + encodeURIComponent(nextPath),
      );
    }
    const { state, nonce } = await mintState(clientSecret, nextPath);
    try {
      // Legacy fallback copy only — verification does not depend on
      // this write being visible at callback time.
      await kv.put(
        "web_oauth_state:" + state,
        JSON.stringify({ next: nextPath }),
        { expirationTtl: STATE_TTL_SECONDS },
      );
    } catch (e) {
      /* signed state stands on its own */
    }
    const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    auth.searchParams.set("client_id", clientId);
    auth.searchParams.set("redirect_uri", redirectUri);
    auth.searchParams.set("response_type", "code");
    auth.searchParams.set("scope", OAUTH_SCOPES);
    auth.searchParams.set("access_type", "offline");
    auth.searchParams.set("prompt", "consent");
    auth.searchParams.set("state", state);
    return redirect(auth.toString(), stateCookie(nonce));
  }

  if (step !== "callback") {
    return json({ ok: false, error: "unknown step" }, 400);
  }

  const code = url.searchParams.get("code") || "";
  const state = url.searchParams.get("state") || "";
  if (!code || !state) {
    return json({ ok: false, error: "missing code or state" }, 400);
  }
  const cookies = parseCookies(request.headers.get("cookie"));
  let stateOk = false;
  let nextPath = "/drive/";
  const signed = await verifyState(clientSecret, state, cookies[STATE_COOKIE] || "");
  if (signed) {
    stateOk = true;
    nextPath = safeNext(signed.next);
  } else {
    // Legacy fallback: flows started before signed state kept their
    // state only in KV. Do NOT consume it here — the old code deleted
    // before exchanging the code, so any later failure (or a browser
    // retry of the callback) turned into "bad or expired state".
    try {
      const raw = await kv.get("web_oauth_state:" + state);
      stateOk = raw !== null;
      if (stateOk) {
        try { nextPath = safeNext(JSON.parse(raw).next); } catch (e) { /* legacy "1" */ }
      }
    } catch (e) {
      stateOk = false;
    }
  }
  if (!stateOk) {
    // Double callback / refresh after a completed sign-in: the code
    // and state are spent but the session cookie is already valid —
    // land the user signed-in instead of showing raw JSON.
    const existing = cookies.rlb_web || "";
    if (existing) {
      try {
        if ((await kv.get("web_session:" + existing)) !== null) {
          return redirect("/site/reader/?linked=1", clearStateCookie());
        }
      } catch (e) { /* fall through to the error */ }
    }
    return redirect("/site/reader/?login_error=expired_state", clearStateCookie());
  }

  // Exchange the code for tokens.
  let tokens;
  try {
    const res = await fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }).toString(),
    });
    tokens = await res.json();
  } catch (e) {
    return json({ ok: false, error: "Google sign-in failed — try again" }, 502);
  }
  if (!tokens || !tokens.access_token || !tokens.refresh_token) {
    // Spent/replayed code (double callback): if a session already
    // exists this sign-in already completed — land signed-in.
    const existing = cookies.rlb_web || "";
    if (existing) {
      try {
        if ((await kv.get("web_session:" + existing)) !== null) {
          return redirect(nextPath + "?linked=1", clearStateCookie());
        }
      } catch (e) { /* fall through */ }
    }
    return redirect("/site/reader/?login_error=google_failed", clearStateCookie());
  }

  // Who signed in?
  let profile;
  try {
    const res = await fetchImpl("https://openidconnect.googleapis.com/v1/userinfo", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    profile = await res.json();
  } catch (e) {
    return json({ ok: false, error: "Google sign-in failed — try again" }, 502);
  }
  const sub = String((profile && profile.sub) || "").trim();
  const email = String((profile && profile.email) || "").trim();
  if (!sub || !email) {
    return json({ ok: false, error: "Google sign-in failed — try again" }, 502);
  }

  // Auto-create the user's RliBook folder (idempotent: if a folder
  // with this name already exists in their Drive, reuse the first).
  let folderId = null;
  try {
    const q = `name = '${FOLDER_NAME}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
    const listRes = await fetchImpl(
      `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=1`,
      { headers: { authorization: `Bearer ${tokens.access_token}` } },
    );
    const list = await listRes.json();
    const existing = list && Array.isArray(list.files) ? list.files[0] : null;
    if (existing && existing.id) {
      folderId = existing.id;
    } else {
      const createRes = await fetchImpl("https://www.googleapis.com/drive/v3/files", {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokens.access_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: FOLDER_NAME, mimeType: "application/vnd.google-apps.folder" }),
      });
      const created = await createRes.json();
      folderId = created && created.id ? String(created.id) : null;
    }
  } catch (e) {
    folderId = null;
  }

  try {
    await kv.put(
      "web_user:" + sub,
      JSON.stringify({
        email,
        name: String((profile && profile.name) || ""),
        folder_id: folderId,
        refresh_token: tokens.refresh_token,
        linked_at: new Date().toISOString(),
      }),
    );
  } catch (e) {
    return json({ ok: false, error: "could not save your Drive link — try again" }, 503);
  }

  const session = randomHex(32);
  try {
    await kv.put("web_session:" + session, sub, { expirationTtl: SESSION_TTL_SECONDS });
  } catch (e) {
    return json({ ok: false, error: "could not start your session — try again" }, 503);
  }
  try {
    await kv.delete("web_oauth_state:" + state);
  } catch (e) { /* TTL cleans it up */ }
  const sep = nextPath.includes("?") ? "&" : "?";
  const target = nextPath + sep + "linked=1" + (folderId ? "" : "&folder=failed");
  return redirect(target, [sessionCookie(session), clearStateCookie()]);
}
