// GET /api/monitor/health -> the Worker's /admin/api/monitor.
// Thin wrapper: every decision lives in ./_shared.js. Exported name
// must exist so Pages never reports a missing handler.

import { forwardToWorker } from "./_shared.js";

export function onRequest(context) {
  return forwardToWorker("health", context.request, context.env);
}
