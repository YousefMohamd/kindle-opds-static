// GET /api/monitor/queue -> the Worker's /admin/api/queue.
// Read-only in slice 1a: the page does not call it yet. Wired now
// so slice 1b adds only the UI, and so the path table is complete.

import { forwardToWorker } from "./_shared.js";

export function onRequest(context) {
  return forwardToWorker("queue", context.request, context.env);
}
