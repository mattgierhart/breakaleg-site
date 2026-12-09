// @implements BR-037, FEA-061: the director portal's JSON API under /api/director/.
// Every route needs a signed-in director and only touches that director's shows. No-store, JSON only.

import { currentDirector, providers, sameOrigin } from './auth.js';
import { getShow, canManage, listShowsFor } from './store.js';
import { summary, publishScript, queueUploads, editShow } from './shows.js';
import { ScriptError } from './script.js';

export const CHECKOUT_URL = 'https://buy.stripe.com/6oU9AUcf5aFjavO4TWgQE00';

const HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: HEADERS });

/** The Cast Pack link for a signed-in director: the webhook ties the order to them (CONTRACT.md section 8). */
export function checkoutUrl(director) {
  const q = new URLSearchParams({ client_reference_id: `d_${director.id}` });
  if (director.email && !director.email.endsWith('@privaterelay.appleid.com')) q.set('prefilled_email', director.email);
  return `${CHECKOUT_URL}?${q}`;
}

async function notifyUpload(env, show, added, director) {
  if (!env.MAILER || !env.INTERNAL_KEY) return;
  try {
    await env.MAILER.fetch('https://mailer/internal/upload', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Internal-Key': env.INTERNAL_KEY },
      body: JSON.stringify({ showId: show.id, name: show.name, code: show.code, director: director.email, files: added.map((f) => ({ name: f.name, kind: f.kind, size: f.size })) }),
    });
  } catch { /* the daily set-up run reads the queue anyway */ }
}

/**
 * @param {Request} request
 * @param {string[]} parts path after /api/director/, split on "/"
 */
export async function handleDirectorApi(request, parts, env, { now = new Date() } = {}) {
  if (!env || !env.SHOWS) return json(500, { error: 'unavailable' });
  if (request.method !== 'GET' && !sameOrigin(request)) return json(403, { error: 'bad_origin' });
  const director = await currentDirector(request, env);
  if (!director) return json(401, { error: 'signed_out', providers: providers(env) });
  const kv = env.SHOWS;

  if (parts.length === 1 && parts[0] === 'me' && request.method === 'GET') {
    const shows = await listShowsFor(kv, director);
    const items = [];
    for (const s of shows) items.push(await summary(kv, s, now));
    items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return json(200, { director: { email: director.email, name: director.name || '' }, shows: items, newShowUrl: checkoutUrl(director) });
  }

  if (parts[0] !== 'shows' || !parts[1]) return json(404, { error: 'not_found' });
  const show = await getShow(kv, parts[1]);
  if (!canManage(director, show)) return json(404, { error: 'not_found' });

  try {
    if (parts.length === 2 && request.method === 'GET') return json(200, { show: await summary(kv, show, now) });

    if (parts.length === 2 && request.method === 'PATCH') {
      const body = await request.json().catch(() => ({}));
      return json(200, { show: await summary(kv, await editShow(kv, show, body, { now }), now) });
    }

    if (parts.length === 3 && parts[2] === 'script' && request.method === 'POST') {
      const form = await request.formData();
      if (form.get('rights') !== 'yes') throw new ScriptError('rights', 'Tick the box to confirm you may share this script with your cast.');
      const file = form.get('file');
      if (!file || typeof file === 'string') throw new ScriptError('no_files', 'Choose a .breakaleg file.');
      const next = await publishScript(kv, show, await file.text(), { now });
      return json(200, { show: await summary(kv, next, now) });
    }

    if (parts.length === 3 && parts[2] === 'uploads' && request.method === 'POST') {
      const form = await request.formData();
      if (form.get('rights') !== 'yes') throw new ScriptError('rights', 'Tick the box to confirm you may share this script with your cast.');
      const files = [];
      for (const f of form.getAll('files')) {
        if (f && typeof f !== 'string') files.push({ name: f.name, type: f.type, bytes: await f.arrayBuffer() });
      }
      const { show: next, added } = await queueUploads(kv, show, files, { now, byEmail: director.email });
      await notifyUpload(env, next, added, director);
      return json(200, { show: await summary(kv, next, now) });
    }
  } catch (e) {
    if (e instanceof ScriptError) return json(400, { error: e.code, message: e.message });
    return json(500, { error: 'unavailable' });
  }
  return json(405, { error: 'method_not_allowed' });
}
