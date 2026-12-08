// /api/monitor/exemptions -> the Worker's /admin/api/exemptions.
// The one route with two methods: GET lists, POST adds (and resolves
// an @username to a tg id through tg.getChat on the Worker side).

import { forwardToWorker } from "./_shared.js";

export function onRequest(context) {
  return forwardToWorker("exemptions", context.request, context.env);
}
