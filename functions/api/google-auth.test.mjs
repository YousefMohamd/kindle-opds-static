// Test for the website Google login + Drive link (functions/api/google-auth.js).
// Standalone Node script — run from the repo root:
//   node functions/api/google-auth.test.mjs
//
// Stubs fetch (globalThis.fetch) for Google's token / userinfo /
// Drive calls and mocks RLIBOOK_KV with a Map. No network, no
// production KV. Exit 0 = all pass.

import { onRequest } from "./google-auth.js";

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) {
    pass++;
    console.log(`  PASS ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${extra ? " — " + extra : ""}`);
  }
}

class MapKv {
  constructor() {
    this.m = new Map();
  }
  async get(k) {
    const v = this.m.get(k);
    return v === undefined ? null : v;
  }
  async put(k, v) {
    this.m.set(k, v);
  }
  async delete(k) {
    this.m.delete(k);
  }
}

function ctx(url, { kv, fetchImpl, headers = {} } = {}) {
  const env = {
    RLIBOOK_KV: kv,
    GOOGLE_CLIENT_ID: "test-client-id.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "test-client-secret",
    __fetch: fetchImpl,
  };
  return { request: new Request(url, { headers }), env };
}

const TOKEN_OK = async () => ({
  json: async () => ({ access_token: "acc-1", refresh_token: "ref-1", expires_in: 3600 }),
});
const USERINFO_OK = async () => ({
  json: async () => ({ sub: "google-sub-123", email: "user@example.com", name: "Test User" }),
});

async function main() {
  // 1) start: 302 to Google with the right params + state stored in KV.
  {
    const kv = new MapKv();
    let seenUrl = "";
    const fetchImpl = async () => {
      throw new Error("start must not call Google");
    };
    const res = await onRequest(
      ctx("https://rlibook.tech/api/google-auth?step=start", { kv, fetchImpl }),
    );
    check("start: 302", res.status === 302);
    seenUrl = res.headers.get("location") || "";
    check("start: Google auth URL", seenUrl.startsWith("https://accounts.google.com/o/oauth2/v2/auth"));
    const u = new URL(seenUrl);
    check("start: client_id", u.searchParams.get("client_id") === "test-client-id.apps.googleusercontent.com");
    check("start: drive.file scope", u.searchParams.get("scope")?.includes("https://www.googleapis.com/auth/drive.file") === true);
    check("start: offline access", u.searchParams.get("access_type") === "offline");
    check("start: redirect_uri", u.searchParams.get("redirect_uri") === "https://rlibook.tech/api/google-auth?step=callback");
    const state = u.searchParams.get("state") || "";
    check("start: state stored in KV", JSON.parse(await kv.get("web_oauth_state:" + state)).next === "/drive/");
  }

  // 1b) start from a non-canonical origin (www / pages.dev) first
  //     canonicalizes onto rlibook.tech — the nonce cookie must be set
  //     on the host the registered redirect_uri lands on, and deriving
  //     redirect_uri from the request origin caused live Error 400
  //     redirect_uri_mismatch.
  {
    const kv = new MapKv();
    const fetchImpl = async () => {
      throw new Error("start must not call Google");
    };
    const res = await onRequest(
      ctx("https://www.rlibook.tech/api/google-auth?step=start&next=%2Fsite%2Freader%2F", { kv, fetchImpl }),
    );
    check(
      "start www: canonicalized to rlibook.tech start",
      res.headers.get("location") ===
        "https://rlibook.tech/api/google-auth?step=start&next=%2Fsite%2Freader%2F",
    );
  }

  // 2) callback with a bad state is refused (and the code is not exchanged).
  {
    const kv = new MapKv();
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return TOKEN_OK();
    };
    const res = await onRequest(
      ctx("https://rlibook.tech/api/google-auth?step=callback&code=abc&state=nope", { kv, fetchImpl }),
    );
    check("callback bad state: redirect to reader with error", res.status === 302 && res.headers.get("location") === "/site/reader/?login_error=expired_state");
    check("callback bad state: no Google call", calls === 0);
  }

  // 3) callback happy path: token + userinfo + folder create -> KV
  //    linkage + session cookie + redirect to /drive/?linked=1.
  {
    const kv = new MapKv();
    await kv.put("web_oauth_state:good-state", "1");
    const seen = [];
    const fetchImpl = async (url, opts) => {
      seen.push(String(url));
      if (String(url).includes("oauth2.googleapis.com/token")) return TOKEN_OK();
      if (String(url).includes("userinfo")) return USERINFO_OK();
      if (String(url).includes("drive/v3/files?q=")) {
        return { json: async () => ({ files: [] }) };
      }
      if (String(url) === "https://www.googleapis.com/drive/v3/files") {
        return { json: async () => ({ id: "folder-xyz" }) };
      }
      throw new Error("unexpected fetch: " + url);
    };
    const res = await onRequest(
      ctx("https://rlibook.tech/api/google-auth?step=callback&code=abc&state=good-state", { kv, fetchImpl }),
    );
    check("callback: 302 to /drive/", res.status === 302 && res.headers.get("location") === "/drive/?linked=1");
    const cookie = res.headers.get("set-cookie") || "";
    check("callback: session cookie set", cookie.startsWith("rlb_web=") && cookie.includes("HttpOnly"));
    const session = cookie.split(";")[0].split("=")[1];
    check("callback: session stored", (await kv.get("web_session:" + session)) === "google-sub-123");
    const stored = JSON.parse((await kv.get("web_user:google-sub-123")) || "null");
    check("callback: user linkage stored", stored && stored.email === "user@example.com");
    check("callback: folder id stored", stored && stored.folder_id === "folder-xyz");
    check("callback: refresh token stored", stored && stored.refresh_token === "ref-1");
    check("callback: state consumed", (await kv.get("web_oauth_state:good-state")) === null);
    check("callback: folder create called", seen.some((u) => u === "https://www.googleapis.com/drive/v3/files"));
  }

  // 4) callback reuses an existing RliBook folder instead of creating one.
  {
    const kv = new MapKv();
    await kv.put("web_oauth_state:s2", "1");
    let created = 0;
    const fetchImpl = async (url) => {
      if (String(url).includes("oauth2.googleapis.com/token")) return TOKEN_OK();
      if (String(url).includes("userinfo")) return USERINFO_OK();
      if (String(url).includes("drive/v3/files?q=")) {
        return { json: async () => ({ files: [{ id: "folder-old" }] }) };
      }
      if (String(url) === "https://www.googleapis.com/drive/v3/files") {
        created++;
        return { json: async () => ({ id: "folder-new" }) };
      }
      throw new Error("unexpected fetch: " + url);
    };
    const res = await onRequest(
      ctx("https://rlibook.tech/api/google-auth?step=callback&code=abc&state=s2", { kv, fetchImpl }),
    );
    check("callback reuse: 302", res.status === 302);
    check("callback reuse: no folder created", created === 0);
    const stored = JSON.parse((await kv.get("web_user:google-sub-123")) || "null");
    check("callback reuse: old folder id kept", stored && stored.folder_id === "folder-old");
  }

  // 4b) start from the reader returns to the reader after callback.
  {
    const kv = new MapKv();
    const fetchImpl = async (url) => {
      if (String(url).includes("oauth2.googleapis.com/token")) return TOKEN_OK();
      if (String(url).includes("userinfo")) return USERINFO_OK();
      if (String(url).includes("drive/v3/files?q=")) return { json: async () => ({ files: [{ id: "folder-old" }] }) };
      throw new Error("unexpected fetch: " + url);
    };
    const start = await onRequest(ctx("https://rlibook.tech/api/google-auth?step=start&next=%2Fsite%2Freader%2F", { kv, fetchImpl }));
    const state = new URL(start.headers.get("location")).searchParams.get("state");
    const res = await onRequest(ctx("https://rlibook.tech/api/google-auth?step=callback&code=abc&state=" + state, { kv, fetchImpl }));
    check("callback next=reader: lands on reader", res.headers.get("location") === "/site/reader/?linked=1");
    const evil = await onRequest(ctx("https://rlibook.tech/api/google-auth?step=start&next=https://evil.example/", { kv, fetchImpl }));
    const st2 = new URL(evil.headers.get("location")).searchParams.get("state");
    check("start evil next: falls back", JSON.parse(await kv.get("web_oauth_state:" + st2)).next === "/drive/");
  }

  // 5) missing OAuth secret -> 503 (fail closed, never an open door).
  {
    const kv = new MapKv();
    const env = { RLIBOOK_KV: kv, GOOGLE_CLIENT_ID: "x", __fetch: async () => TOKEN_OK() };
    const res = await onRequest({
      request: new Request("https://rlibook.tech/api/google-auth?step=start"),
      env,
    });
    check("missing secret: 503", res.status === 503);
  }

  // 6) token exchange failure -> 502.
  {
    const kv = new MapKv();
    await kv.put("web_oauth_state:s3", "1");
    const fetchImpl = async () => ({ json: async () => ({ error: "invalid_grant" }) });
    const res = await onRequest(
      ctx("https://rlibook.tech/api/google-auth?step=callback&code=bad&state=s3", { kv, fetchImpl }),
    );
    check("token failure: redirect to reader with error", res.status === 302 && res.headers.get("location") === "/site/reader/?login_error=google_failed");
  }

  // 7) signout deletes the session and clears the cookie.
  {
    const kv = new MapKv();
    await kv.put("web_session:tok-1", "google-sub-123");
    const res = await onRequest(
      ctx("https://rlibook.tech/api/google-auth?step=signout", {
        kv,
        fetchImpl: async () => TOKEN_OK(),
        headers: { cookie: "rlb_web=tok-1" },
      }),
    );
    check("signout: 302 to /drive/", res.status === 302 && res.headers.get("location") === "/drive/");
    check("signout: session deleted", (await kv.get("web_session:tok-1")) === null);
    check("signout: cookie cleared", (res.headers.get("set-cookie") || "").includes("Max-Age=0"));
  }

  // 8) signed state survives a KV miss at callback (eventual
  //    consistency — the live "bad or expired sign-in state" bug):
  //    start, delete the KV copy, callback with the nonce cookie.
  {
    const kv = new MapKv();
    const fetchImpl = async (url) => {
      if (String(url).includes("oauth2.googleapis.com/token")) return TOKEN_OK();
      if (String(url).includes("userinfo")) return USERINFO_OK();
      if (String(url).includes("drive/v3/files?q=")) return { json: async () => ({ files: [{ id: "folder-old" }] }) };
      throw new Error("unexpected fetch: " + url);
    };
    const start = await onRequest(ctx("https://rlibook.tech/api/google-auth?step=start&next=%2Fsite%2Freader%2F", { kv, fetchImpl }));
    const state = new URL(start.headers.get("location")).searchParams.get("state");
    const nonceCookie = (start.headers.get("set-cookie") || "").split(";")[0];
    check("signed state: nonce cookie set", nonceCookie.startsWith("rlb_oauth_nonce="));
    await kv.delete("web_oauth_state:" + state); // simulate KV not yet propagated
    const res = await onRequest(ctx("https://rlibook.tech/api/google-auth?step=callback&code=abc&state=" + encodeURIComponent(state), { kv, fetchImpl, headers: { cookie: nonceCookie } }));
    check("signed state + KV miss: lands on reader", res.headers.get("location") === "/site/reader/?linked=1");
    // Same state, wrong browser (no nonce cookie) and no KV copy: refused.
    const res2 = await onRequest(ctx("https://rlibook.tech/api/google-auth?step=callback&code=abc&state=" + encodeURIComponent(state), { kv, fetchImpl }));
    check("signed state without nonce cookie: refused", res2.headers.get("location") === "/site/reader/?login_error=expired_state");
    // Tampered payload: refused.
    const tampered = state.slice(0, -2) + (state.endsWith("aa") ? "bb" : "aa");
    const res3 = await onRequest(ctx("https://rlibook.tech/api/google-auth?step=callback&code=abc&state=" + encodeURIComponent(tampered), { kv, fetchImpl, headers: { cookie: nonceCookie } }));
    check("tampered state: refused", res3.headers.get("location") === "/site/reader/?login_error=expired_state");
  }

  // 9) double callback after a completed sign-in lands signed-in.
  {
    const kv = new MapKv();
    await kv.put("web_session:tok-live", "google-sub-123");
    const res = await onRequest(ctx("https://rlibook.tech/api/google-auth?step=callback&code=spent&state=gone", {
      kv,
      fetchImpl: async () => { throw new Error("must not exchange a spent code"); },
      headers: { cookie: "rlb_web=tok-live" },
    }));
    check("double callback with live session: lands linked", res.headers.get("location") === "/site/reader/?linked=1");
  }

  console.log(`\ngoogle-auth: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main();
