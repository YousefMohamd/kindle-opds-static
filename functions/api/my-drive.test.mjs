// Test for the website Drive library (functions/api/my-drive.js).
// Standalone Node script — run from the repo root:
//   node functions/api/my-drive.test.mjs
//
// Stubs fetch (via env.__fetch) for Google's token + Drive calls
// and mocks RLIBOOK_KV with a Map. No network, no production KV.
// Exit 0 = all pass.

import { onRequest } from "./my-drive.js";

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

async function seedUser(kv) {
  await kv.put("web_session:tok-1", "google-sub-123");
  await kv.put(
    "web_user:google-sub-123",
    JSON.stringify({
      email: "user@example.com",
      name: "Test User",
      folder_id: "folder-xyz",
      refresh_token: "ref-1",
    }),
  );
}

function ctx(method, { kv, fetchImpl, headers = {}, body = null } = {}) {
  const env = {
    RLIBOOK_KV: kv,
    GOOGLE_CLIENT_ID: "test-client-id.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "test-client-secret",
    __fetch: fetchImpl,
  };
  const init = { method, headers };
  if (body) init.body = body;
  return { request: new Request("https://rlibook.tech/api/my-drive", init), env };
}

const TOKEN_OK = async () => ({
  json: async () => ({ access_token: "acc-1", expires_in: 3600 }),
});

async function main() {
  // 1) No cookie -> 401 (never touches Google).
  {
    const kv = new MapKv();
    let calls = 0;
    const res = await onRequest(
      ctx("GET", { kv, fetchImpl: async () => { calls++; return TOKEN_OK(); } }),
    );
    check("no session: 401", res.status === 401);
    check("no session: no Google call", calls === 0);
  }

  // 2) Bad session -> 401.
  {
    const kv = new MapKv();
    const res = await onRequest(
      ctx("GET", { kv, fetchImpl: async () => TOKEN_OK(), headers: { cookie: "rlb_web=nope" } }),
    );
    check("bad session: 401", res.status === 401);
  }

  // 3) GET lists the folder's books (refresh token -> access token -> files.list).
  {
    const kv = new MapKv();
    await seedUser(kv);
    const seen = [];
    const fetchImpl = async (url, opts) => {
      seen.push(String(url));
      if (String(url).includes("oauth2.googleapis.com/token")) return TOKEN_OK();
      if (String(url).includes("drive/v3/files?q=")) {
        check("list: folder in query", String(url).includes(encodeURIComponent("'folder-xyz' in parents")));
        return {
          json: async () => ({
            files: [
              { id: "f1", name: "Book One.epub", mimeType: "application/epub+zip", size: "1234", modifiedTime: "2026-12-08T10:00:00Z" },
              { id: "f2", name: "Book Two.pdf", mimeType: "application/pdf", size: "5678", modifiedTime: "2026-12-07T10:00:00Z" },
            ],
          }),
        };
      }
      throw new Error("unexpected fetch: " + url);
    };
    const res = await onRequest(ctx("GET", { kv, fetchImpl, headers: { cookie: "rlb_web=tok-1" } }));
    const body = await res.json();
    check("list: 200 + ok", res.status === 200 && body.ok === true);
    check("list: folder id", body.folder_id === "folder-xyz");
    check("list: two files", Array.isArray(body.files) && body.files.length === 2);
    check("list: first file fields", body.files[0].name === "Book One.epub" && body.files[0].size === 1234);
    check("list: refresh grant called", seen.some((u) => u.includes("oauth2.googleapis.com/token")));
  }

  // 4) Refresh-token failure -> 401 (sign in again).
  {
    const kv = new MapKv();
    await seedUser(kv);
    const fetchImpl = async () => ({ json: async () => ({ error: "invalid_grant" }) });
    const res = await onRequest(ctx("GET", { kv, fetchImpl, headers: { cookie: "rlb_web=tok-1" } }));
    check("refresh failure: 401", res.status === 401);
  }

  // 5) POST uploads a book into the user's folder.
  {
    const kv = new MapKv();
    await seedUser(kv);
    let uploadBody = null;
    let uploadCt = "";
    const fetchImpl = async (url, opts) => {
      if (String(url).includes("oauth2.googleapis.com/token")) return TOKEN_OK();
      if (String(url).includes("upload/drive/v3/files")) {
        uploadBody = opts.body;
        uploadCt = opts.headers["content-type"] || "";
        return { json: async () => ({ id: "new-file-1", name: "My Book.epub" }) };
      }
      throw new Error("unexpected fetch: " + url);
    };
    const form = new FormData();
    form.append("file", new File([new TextEncoder().encode("fake-epub-bytes")], "My Book.epub", { type: "application/epub+zip" }));
    const res = await onRequest(
      ctx("POST", { kv, fetchImpl, headers: { cookie: "rlb_web=tok-1" }, body: form }),
    );
    const body = await res.json();
    check("upload: 200 + id", res.status === 200 && body.ok === true && body.id === "new-file-1");
    check("upload: multipart content-type", uploadCt.startsWith("multipart/related; boundary="));
    const text = new TextDecoder().decode(uploadBody);
    check("upload: metadata names the file + folder", text.includes('"name":"My Book.epub"') && text.includes('"parents":["folder-xyz"]'));
    check("upload: file bytes included", text.includes("fake-epub-bytes"));
  }

  // 6) POST refuses a non-book file.
  {
    const kv = new MapKv();
    await seedUser(kv);
    let calls = 0;
    const fetchImpl = async (url) => {
      if (String(url).includes("oauth2.googleapis.com/token")) return TOKEN_OK();
      calls++;
      throw new Error("must not upload");
    };
    const form = new FormData();
    form.append("file", new File([new TextEncoder().encode("x")], "notes.exe", { type: "application/octet-stream" }));
    const res = await onRequest(
      ctx("POST", { kv, fetchImpl, headers: { cookie: "rlb_web=tok-1" }, body: form }),
    );
    check("upload non-book: 400", res.status === 400);
    check("upload non-book: no Drive call", calls === 0);
  }

  // 7) POST refuses an oversize file (> 20 MB).
  {
    const kv = new MapKv();
    await seedUser(kv);
    let calls = 0;
    const fetchImpl = async (url) => {
      if (String(url).includes("oauth2.googleapis.com/token")) return TOKEN_OK();
      calls++;
      throw new Error("must not upload");
    };
    const form = new FormData();
    const big = new Uint8Array(21 * 1024 * 1024);
    form.append("file", new File([big], "Big.epub", { type: "application/epub+zip" }));
    const res = await onRequest(
      ctx("POST", { kv, fetchImpl, headers: { cookie: "rlb_web=tok-1" }, body: form }),
    );
    check("upload oversize: 413", res.status === 413);
    check("upload oversize: no Drive call", calls === 0);
  }

  // 8) A user with no folder yet gets 409 (link Drive again).
  {
    const kv = new MapKv();
    await kv.put("web_session:tok-2", "google-sub-999");
    await kv.put(
      "web_user:google-sub-999",
      JSON.stringify({ email: "u2@example.com", folder_id: null, refresh_token: "ref-9" }),
    );
    const fetchImpl = async (url) => {
      if (String(url).includes("oauth2.googleapis.com/token")) return TOKEN_OK();
      throw new Error("must not list");
    };
    const res = await onRequest(ctx("GET", { kv, fetchImpl, headers: { cookie: "rlb_web=tok-2" } }));
    check("no folder: 409", res.status === 409);
  }

  console.log(`\nmy-drive: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main();
