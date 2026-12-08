// POST /api/monitor/resolve -> the Worker's /admin/api/queue/resolve.
// POST only, enforced by the table in ./_shared.js before any fetch.
// The Worker still runs isAuthorized and still sends the DM: the
// proxy adds a gate in front, it never replaces one.

import { forwardToWorker } from "./_shared.js";

export function onRequest(context) {
  return forwardToWorker("resolve", context.request, context.env);
}
