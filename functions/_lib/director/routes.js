// @implements BR-037: the /auth/* routes. Each provider shows up only when its secrets are set (auth.providers).
import {
  providers, googleStart, googleCallback, appleStart, appleCallback, emailStart, emailVerify, signOut, sameOrigin,
} from './auth.js';

const text = (status, body) => new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });

// Mail scanners open links in emails; a one-time sign-in link must not be used up by a GET.
export function confirmPage(token) {
  const t = String(token).replace(/[^A-Za-z0-9_-]/g, '');
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Sign in · Break a Leg</title><link rel="stylesheet" href="/assets/site.css"><link rel="stylesheet" href="/assets/director.css"></head><body class="dp"><main class="dp-signin"><div class="dp-card"><h1>Sign in to Break a Leg</h1><p>Tap the button to finish signing in on this device.</p><form method="post" action="/auth/email/verify"><input type="hidden" name="t" value="${t}"><button class="btn btn-primary" type="submit">Sign in</button></form></div></main></body></html>`, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } });
}

export async function handleAuth(request, parts, env, deps = {}) {
  if (!env || !env.SHOWS) return text(500, 'Unavailable');
  const url = new URL(request.url);
  const origin = url.origin;
  const on = providers(env);
  const [who, step] = parts;
  const m = request.method;

  if (who === 'providers' && m === 'GET') return json(200, on);
  if (who === 'logout' && m === 'POST') {
    if (!sameOrigin(request)) return text(403, 'Forbidden');
    return signOut(request, env, origin);
  }
  if (who === 'google' && on.google) {
    if (step === 'start' && m === 'GET') return googleStart(env, origin);
    if (step === 'callback' && m === 'GET') return googleCallback(env, origin, url, deps.fetch);
  }
  if (who === 'apple' && on.apple) {
    if (step === 'start' && m === 'GET') return appleStart(env, origin);
    // Apple posts the result back from appleid.apple.com (cross-site), so no Origin check here; the one-time
    // state stored in KV is what ties it to the start.
    if (step === 'callback' && m === 'POST') return appleCallback(env, origin, await request.formData(), deps.fetch);
  }
  if (who === 'email' && on.email) {
    if (step === 'start' && m === 'POST') {
      if (!sameOrigin(request)) return json(403, { error: 'bad_origin' });
      const body = await request.json().catch(() => ({}));
      const r = await emailStart(env, origin, body.email);
      return json(r.ok ? 200 : 400, r);
    }
    if (step === 'verify' && m === 'GET') return confirmPage(url.searchParams.get('t') || '');
    if (step === 'verify' && m === 'POST') {
      if (!sameOrigin(request)) return text(403, 'Forbidden');
      const form = await request.formData();
      return emailVerify(env, origin, String(form.get('t') || ''));
    }
  }
  return text(404, 'Not found');
}
