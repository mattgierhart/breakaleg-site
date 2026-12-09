// /auth/* : director sign-in (BR-037). Logic and tests: functions/_lib/director/routes.js.
import { handleAuth } from '../_lib/director/routes.js';

export function onRequest(context) {
  const p = context.params.path;
  const parts = (Array.isArray(p) ? p : [p]).filter(Boolean);
  return handleAuth(context.request, parts, context.env);
}
