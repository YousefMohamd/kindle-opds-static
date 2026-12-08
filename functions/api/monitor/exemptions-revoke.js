// POST /api/monitor/exemptions-revoke -> the Worker's
// /admin/api/exemptions/revoke. POST only; a GET is a 405 from the
// table, never a fetch.

import { forwardToWorker } from "./_shared.js";

export function onRequest(context) {
  return forwardToWorker("exemptions-revoke", context.request, context.env);
}
