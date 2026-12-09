// /api/director/* : the director portal API (BR-037). Logic and tests: functions/_lib/director/api.js.
import { handleDirectorApi } from '../../_lib/director/api.js';

export function onRequest(context) {
  const p = context.params.path;
  const parts = (Array.isArray(p) ? p : [p]).filter(Boolean);
  return handleDirectorApi(context.request, parts, context.env);
}
