// Cloudflare Pages Function helper for item 1a slice 1: the monitor
// proxy and its caller gate. Design: MONITOR-UI-REVIEW-2026-12-08.md.
//
// One implementation, six allowed routes. Every other file under
// functions/api/monitor/ is a thin wrapper (gate, lookup, forward). A
// name that is not in ALLOWED never reaches the Worker, so
// /admin/api/settings and /admin/api/catalog are unreachable from the
// site even for a caller holding the site session. That is why this is
// a table and not a suffix proxy: a wildcard that appended the caller's
// segment to a base URL would forward /admin/api/settings the moment
// someone typed it.
//
// The Worker is unchanged by this slice and no CORS header is added
// anywhere. The browser only ever talks to the site; the Authorization
// header is built here, server-side, from env.BOT_ADMIN_TOKEN. That
// value is a Pages secret and appears nowhere in the repository.
//
// The gate accepts EITHER credential the owner already holds: the
// fingerprint gate that /admin/reports uses, or the rlb_mon password
// session that the admin hub uses. A caller with neither gets 403 and
// the Worker is never called.

import { fingerprintFromRequest, verifyOwner } from "../admin-reports.js";
import { parseCookies } from "../identify.js";

export const WORKER_BASE = "https://rlibook-bot.mohamedyou1357.workers.dev";

const TIMEOUT_MS = 10000;
// Deliberately a literal, NOT identify.js's COOKIE_NAME: that export is
// the FINGERPRINT cookie (rlb_fp). The monitor session cookie is
// rlb_mon, and libraries-monitor.js declares the same literal for the
// same reason. Swapping this for the import would read the wrong cookie
// and reject every session-authenticated caller.
const COOKIE_NAME = "rlb_mon";

/** Site path name -> Worker path + allowed methods. Nothing outside
 *  this map is reachable, by any method. */
const ALLOWED = new Map([
  ["health", { path: "/admin/api/monitor", methods: ["GET"] }],
  ["logs", { path: "/admin/api/logs", methods: ["GET"] }],
  ["queue", { path: "/admin/api/queue", methods: ["GET"] }],
  ["resolve", { path: "/admin/api/queue/resolve", methods: ["POST"] }],
  ["exemptions", { path: "/admin/api/exemptions", methods: ["GET", "POST"] }],
  ["exemptions-revoke", { path: "/admin/api/exemptions/revoke", methods: ["POST"] }],
]);

export function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export function notFound() {
  return json({ ok: false, error: "not_found" }, 404);
}

async function sha256Hex(str) {
  const data = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return [...new Uint8Array(data)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Lengths must match before the byte loop, same as libraries-monitor.js.
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** True when the request carries a valid rlb_mon session. Copied from
 *  libraries-monitor.js isAuthed (that module exports only onRequest),
 *  including the fail-closed posture: no MONITOR_PASSWORD, no session. */
async function sessionValid(env, request) {
  const pw = (env && env.MONITOR_PASSWORD) || "";
  if (typeof pw !== "string" || pw.length === 0) return false;
  const cookie = (parseCookies(request.headers.get("cookie") || "")[COOKIE_NAME] || "").trim();
  if (!cookie) return false;
  return safeEqual(cookie, await sha256Hex(pw));
}

/** The either-gate. Fingerprint owner first (the /admin/reports gate),
 *  then the rlb_mon session. A KV failure while verifying is 503, not
 *  403: the caller is not told "you are not the owner" when the store
 *  is unreadable. */
export async function isOwnerOrSession(env, request) {
  const gate = await verifyOwner(env, fingerprintFromRequest(request));
  if (gate.ok) return { ok: true, via: "fingerprint" };
  if (gate.error === "E_KV") return { ok: false, status: 503 };
  if (await sessionValid(env, request)) return { ok: true, via: "session" };
  return { ok: false, status: 403 };
}

/** Gate, look the name up in the table, forward to the fixed Worker
 *  path. Only Content-Type is copied from the caller; Authorization is
 *  built here. On a non-200 the Worker's status is passed through with
 *  a short {ok:false,error}: the Worker's own error string when it sent
 *  one, "upstream_error" otherwise. Raw response text is never echoed. */
export async function forwardToWorker(name, request, env) {
  const route = ALLOWED.get(name);
  if (!route) return notFound();
  if (!route.methods.includes(request.method)) {
    return json({ ok: false, error: "method_not_allowed" }, 405);
  }
  const gate = await isOwnerOrSession(env, request);
  if (!gate.ok) return json({ ok: false, error: "unauthorized" }, gate.status);

  const token = (env && env.BOT_ADMIN_TOKEN) || "";
  if (typeof token !== "string" || token.trim().length === 0) {
    return json({ ok: false, error: "not_configured" }, 503);
  }

  const url = new URL(request.url);
  const target = WORKER_BASE + route.path
    + (request.method === "GET" ? url.search : "");

  const headers = new Headers();
  headers.set("authorization", "Bearer " + token.trim());
  const contentType = request.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const init = { method: request.method, headers, signal: controller.signal };
  if (request.method === "POST") init.body = await request.text();

  let res;
  try {
    res = await fetch(target, init);
  } catch (e) {
    return json(
      { ok: false, error: controller.signal.aborted ? "upstream_timeout" : "upstream_unreachable" },
      controller.signal.aborted ? 504 : 502,
    );
  } finally {
    clearTimeout(timer);
  }

  let parsed = null;
  try {
    parsed = JSON.parse(await res.text());
  } catch (e) {
    parsed = null;
  }
  if (res.status === 200) {
    if (parsed && typeof parsed === "object") return json(parsed, 200);
    return json({ ok: false, error: "upstream_error" }, 502);
  }
  const err = parsed && typeof parsed.error === "string" && parsed.error
    ? parsed.error.slice(0, 200)
    : "upstream_error";
  return json({ ok: false, error: err }, res.status);
}

/** Inert route: Pages ignores underscore-prefixed files today, but if a
 *  future router change ever exposes this path it 404s instead of
 *  throwing "no onRequest export". */
export function onRequest() {
  return notFound();
}
