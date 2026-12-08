// GET /api/monitor/logs -> the Worker's /admin/api/logs.
// Thin wrapper: the gate, the path table and the forwarding live in
// ./_shared.js. Query params (day, level, q, limit) ride through
// untouched: forwardToWorker appends url.search for GET requests, and
// the Worker's getMonitorLogs does the validation (limit clamped
// 1..500, day defaults to monlog:latest).

import { forwardToWorker } from "./_shared.js";

export function onRequest(context) {
  return forwardToWorker("logs", context.request, context.env);
}
