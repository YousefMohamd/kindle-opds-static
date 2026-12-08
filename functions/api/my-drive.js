// Cloudflare Pages Function: website users — my Drive library (RliBook, item 6).
// Routes: GET /api/my-drive | POST /api/my-drive
//
//   GET /api/my-drive
//     -> 200 { ok:true, folder_id, files:[{ id, name, mimeType, size, modifiedTime }] }
//        — the contents of the user's own RliBook Drive folder (their
//        library; the folder IS the database). 401 when not signed in.
//   POST /api/my-drive  (multipart/form-data, field "file")
//     -> 200 { ok:true, id, name } — the uploaded book lands in the
//        user's RliBook folder. 20 MB cap (the bot's direct-download
//        cap); only book files are accepted (epub/pdf/mobi/azw3/txt/
//        doc/docx/cbz/cbr — anything else is refused, never stored).
//
// Auth: the rlb_web session cookie set by /api/google-auth (30-day
// session in KV, web_session:<token> -> Google sub). The user's
// refresh token (KV web_user:<sub>) mints a fresh access token on
// every call — no token is ever stored in a cookie or returned to
// the browser. A user can only ever touch THEIR OWN folder: the
// folder id comes from their stored linkage, never from the request.
//
// Env (Pages dashboard -> Settings -> Functions):
//   RLIBOOK_KV (required — sessions + user linkages)
//   GOOGLE_CLIENT_ID (var, required — refresh-token grant)
//   GOOGLE_CLIENT_SECRET (secret, required — refresh-token grant)

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const BOOK_EXTS = new Set(["epub", "pdf", "mobi", "azw3", "txt", "doc", "docx", "cbz", "cbr"]);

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

async function loadSession(env, request) {
  const kv = env && env.RLIBOOK_KV;
  if (!kv || typeof kv.get !== "function") return { error: "account service unavailable", status: 503 };
  const token = parseCookies(request.headers.get("cookie")).rlb_web || "";
  if (!token) return { error: "not signed in", status: 401 };
  let sub = null;
  let user = null;
  try {
    sub = await kv.get("web_session:" + token);
    if (!sub) return { error: "session expired — sign in again", status: 401 };
    const raw = await kv.get("web_user:" + sub);
    if (!raw) return { error: "Drive link missing — link your Drive again", status: 401 };
    user = JSON.parse(raw);
  } catch (e) {
    return { error: "account service unavailable", status: 503 };
  }
  if (!user || !user.refresh_token) {
    return { error: "Drive link missing — link your Drive again", status: 401 };
  }
  return { sub, user };
}

async function mintAccessToken(env, refreshToken, fetchImpl) {
  const clientId = ((env && env.GOOGLE_CLIENT_ID) || "").trim();
  const clientSecret = ((env && env.GOOGLE_CLIENT_SECRET) || "").trim();
  if (!clientId || !clientSecret) return null;
  try {
    const res = await fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        refresh_token: refreshToken,
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "refresh_token",
      }).toString(),
    });
    const data = await res.json();
    return data && data.access_token ? String(data.access_token) : null;
  } catch (e) {
    return null;
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  const fetchImpl = (env && env.__fetch) || fetch;

  const session = await loadSession(env, request);
  if (session.error) return json({ ok: false, error: session.error }, session.status);
  const { user } = session;
  const folderId = user.folder_id || null;
  if (!folderId) {
    return json({ ok: false, error: "no RliBook folder yet — link your Drive again" }, 409);
  }

  const access = await mintAccessToken(env, user.refresh_token, fetchImpl);
  if (!access) {
    return json({ ok: false, error: "Google sign-in expired — link your Drive again" }, 401);
  }
  const auth = { authorization: `Bearer ${access}` };

  if (request.method === "GET") {
    let data;
    try {
      const q = `'${folderId}' in parents and trashed = false`;
      const res = await fetchImpl(
        `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,mimeType,size,modifiedTime)&orderBy=modifiedTime desc&pageSize=100`,
        { headers: auth },
      );
      data = await res.json();
    } catch (e) {
      return json({ ok: false, error: "could not read your Drive folder — try again" }, 502);
    }
    const files = Array.isArray(data && data.files)
      ? data.files.map((f) => ({
          id: String(f.id || ""),
          name: String(f.name || ""),
          mimeType: String(f.mimeType || ""),
          size: f.size != null ? Number(f.size) : null,
          modifiedTime: String(f.modifiedTime || ""),
        }))
      : [];
    return json({ ok: true, folder_id: folderId, files });
  }

  if (request.method === "POST") {
    let form;
    try {
      form = await request.formData();
    } catch (e) {
      return json({ ok: false, error: "send the book as a file" }, 400);
    }
    const file = form.get("file");
    if (!file || typeof file.arrayBuffer !== "function") {
      return json({ ok: false, error: "send the book as a file" }, 400);
    }
    const name = String(file.name || "").trim();
    const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
    if (!name || !BOOK_EXTS.has(ext)) {
      return json({ ok: false, error: "only book files (EPUB, PDF, MOBI, AZW3, TXT, DOC, DOCX, CBZ, CBR)" }, 400);
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      return json({ ok: false, error: "the book is over 20 MB — send a smaller file" }, 413);
    }
    let bytes;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch (e) {
      return json({ ok: false, error: "could not read the file — try again" }, 400);
    }
    // Drive multipart upload: metadata part + media part.
    const boundary = "rlibook-" + Math.random().toString(36).slice(2);
    const meta = JSON.stringify({ name, parents: [folderId] });
    const head = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${file.type || "application/octet-stream"}\r\n\r\n`;
    const tail = `\r\n--${boundary}--`;
    const headBytes = new TextEncoder().encode(head);
    const tailBytes = new TextEncoder().encode(tail);
    const body = new Uint8Array(headBytes.length + bytes.length + tailBytes.length);
    body.set(headBytes, 0);
    body.set(bytes, headBytes.length);
    body.set(tailBytes, headBytes.length + bytes.length);
    let created;
    try {
      const res = await fetchImpl(
        "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name",
        {
          method: "POST",
          headers: { ...auth, "content-type": `multipart/related; boundary=${boundary}` },
          body,
        },
      );
      created = await res.json();
    } catch (e) {
      return json({ ok: false, error: "the upload failed — try again" }, 502);
    }
    if (!created || !created.id) {
      return json({ ok: false, error: "the upload failed — try again" }, 502);
    }
    return json({ ok: true, id: String(created.id), name: String(created.name || name) });
  }

  return json({ ok: false, error: "method not allowed" }, 405);
}
