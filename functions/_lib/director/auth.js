// @implements BR-037: director sign-in. Google (OpenID Connect code flow + PKCE), Sign in with Apple (web, form_post)
// and an email link where a sender is configured. Only verified emails create accounts (store.upsertDirector).
// Secrets (Cloudflare Pages > Settings > Variables and Secrets): GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET,
// APPLE_CLIENT_ID (Services ID), APPLE_TEAM_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY (the .p8 text). A provider whose
// secrets are missing is simply not offered.

import {
  createSession, endSession, readSession, saveOAuthState, takeOAuthState, upsertDirector,
  randomToken, sha256Hex, normEmail, SESSION_TTL,
} from './store.js';

export const COOKIE = 'bal_dir';
const enc = new TextEncoder();

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlText = (text) => b64url(enc.encode(text));

export function decodeJwtPayload(jwt) {
  const part = String(jwt || '').split('.')[1];
  if (!part) return null;
  try {
    const s = part.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
  } catch { return null; }
}

export async function pkceChallenge(verifier) {
  return b64url(await crypto.subtle.digest('SHA-256', enc.encode(verifier)));
}

export function providers(env = {}) {
  return {
    google: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
    apple: Boolean(env.APPLE_CLIENT_ID && env.APPLE_TEAM_ID && env.APPLE_KEY_ID && env.APPLE_PRIVATE_KEY),
    // Email links need a sender that reaches any address (Email Service); EMAIL_SIGNIN=on once it is set up.
    email: Boolean(env.MAILER && env.INTERNAL_KEY && env.EMAIL_SIGNIN === 'on'),
  };
}

// ---------- cookies ----------

export function readCookie(request, name = COOKIE) {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

export function sessionCookie(token, maxAge = SESSION_TTL) {
  return `${COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

export const clearCookie = () => `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

export async function currentDirector(request, env) {
  const token = readCookie(request);
  if (!token || !env.SHOWS) return null;
  try { return await readSession(env.SHOWS, token); } catch { return null; }
}

/** Same-origin check for state-changing requests (the cookie is SameSite=Lax; this closes the rest). */
export function sameOrigin(request) {
  const origin = request.headers.get('Origin');
  if (!origin) return request.method === 'GET' || request.method === 'HEAD';
  return origin === new URL(request.url).origin;
}

function redirect(location, cookie) {
  const headers = { Location: location, 'Cache-Control': 'no-store' };
  if (cookie) headers['Set-Cookie'] = cookie;
  return new Response(null, { status: 302, headers });
}

const back = (origin, problem) => redirect(`${origin}/director/${problem ? `?signin=${encodeURIComponent(problem)}` : ''}`);

async function finish(env, origin, who) {
  const director = await upsertDirector(env.SHOWS, who);
  if (!director) return back(origin, 'unverified');
  const token = await createSession(env.SHOWS, director.id);
  return redirect(`${origin}/director/`, sessionCookie(token));
}

// ---------- Google ----------

export async function googleStart(env, origin) {
  const state = randomToken(24);
  const nonce = randomToken(16);
  const verifier = randomToken(48);
  await saveOAuthState(env.SHOWS, state, { provider: 'google', verifier, nonce });
  const q = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID, redirect_uri: `${origin}/auth/google/callback`, response_type: 'code',
    scope: 'openid email profile', state, nonce, code_challenge: await pkceChallenge(verifier),
    code_challenge_method: 'S256', prompt: 'select_account',
  });
  return redirect(`https://accounts.google.com/o/oauth2/v2/auth?${q}`);
}

export async function googleCallback(env, origin, url, fetchImpl = fetch) {
  const saved = await takeOAuthState(env.SHOWS, url.searchParams.get('state'));
  const code = url.searchParams.get('code');
  if (!saved || saved.provider !== 'google' || !code) return back(origin, 'expired');
  const res = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: `${origin}/auth/google/callback`, grant_type: 'authorization_code', code_verifier: saved.verifier,
    }),
  });
  if (!res.ok) return back(origin, 'failed');
  // The id_token came straight from Google's token endpoint over TLS, so its claims can be trusted without a
  // signature check (OpenID Connect Core 3.1.3.7, step 6). We still check audience, issuer, nonce and expiry.
  const claims = decodeJwtPayload((await res.json()).id_token);
  const now = Math.floor(Date.now() / 1000);
  if (!claims || claims.aud !== env.GOOGLE_CLIENT_ID || !['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss)
    || claims.nonce !== saved.nonce || !(claims.exp > now)) return back(origin, 'failed');
  return finish(env, origin, {
    provider: 'google', sub: String(claims.sub), email: claims.email,
    emailVerified: claims.email_verified === true || claims.email_verified === 'true', name: claims.name || '',
  });
}

// ---------- Apple ----------

function pemToPkcs8(pem) {
  const b = String(pem).replace(/-----[^-]+-----/g, '').replace(/\\n/g, '').replace(/\s+/g, '');
  return Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
}

/** The client_secret Apple wants: an ES256 JWT signed with the Sign in with Apple key. */
export async function appleClientSecret(env, nowSeconds = Math.floor(Date.now() / 1000)) {
  const key = await crypto.subtle.importKey('pkcs8', pemToPkcs8(env.APPLE_PRIVATE_KEY), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64urlText(JSON.stringify({ alg: 'ES256', kid: env.APPLE_KEY_ID }));
  const body = b64urlText(JSON.stringify({ iss: env.APPLE_TEAM_ID, iat: nowSeconds, exp: nowSeconds + 300, aud: 'https://appleid.apple.com', sub: env.APPLE_CLIENT_ID }));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(sig)}`;
}

export async function appleStart(env, origin) {
  const state = randomToken(24);
  const nonce = randomToken(16);
  await saveOAuthState(env.SHOWS, state, { provider: 'apple', nonce });
  const q = new URLSearchParams({
    client_id: env.APPLE_CLIENT_ID, redirect_uri: `${origin}/auth/apple/callback`, response_type: 'code',
    scope: 'name email', response_mode: 'form_post', state, nonce,
  });
  return redirect(`https://appleid.apple.com/auth/authorize?${q}`);
}

export async function appleCallback(env, origin, form, fetchImpl = fetch) {
  const saved = await takeOAuthState(env.SHOWS, form.get('state'));
  const code = form.get('code');
  if (!saved || saved.provider !== 'apple' || !code) return back(origin, 'expired');
  const res = await fetchImpl('https://appleid.apple.com/auth/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.APPLE_CLIENT_ID, client_secret: await appleClientSecret(env), code,
      grant_type: 'authorization_code', redirect_uri: `${origin}/auth/apple/callback`,
    }),
  });
  if (!res.ok) return back(origin, 'failed');
  const claims = decodeJwtPayload((await res.json()).id_token);
  const now = Math.floor(Date.now() / 1000);
  if (!claims || claims.aud !== env.APPLE_CLIENT_ID || claims.iss !== 'https://appleid.apple.com'
    || claims.nonce !== saved.nonce || !(claims.exp > now)) return back(origin, 'failed');
  let name = '';
  try { const u = JSON.parse(form.get('user') || '{}'); name = [u.name?.firstName, u.name?.lastName].filter(Boolean).join(' '); } catch { /* first sign-in only */ }
  return finish(env, origin, {
    provider: 'apple', sub: String(claims.sub), email: claims.email,
    emailVerified: claims.email_verified === true || claims.email_verified === 'true', name,
  });
}

// ---------- email link ----------

export const EMAIL_LINK_TTL = 900;

export async function emailStart(env, origin, email) {
  const e = normEmail(email);
  if (!e) return { ok: false, error: 'bad_email' };
  // One email a minute per address, so the form can't be used to flood someone's inbox.
  const rateKey = `emailrate:${await sha256Hex(e)}`;
  if (await env.SHOWS.get(rateKey)) return { ok: false, error: 'too_soon' };
  await env.SHOWS.put(rateKey, '1', { expirationTtl: 60 });
  const token = randomToken(32);
  await env.SHOWS.put(`emaillink:${await sha256Hex(token)}`, JSON.stringify({ email: e }), { expirationTtl: EMAIL_LINK_TTL });
  const link = `${origin}/auth/email/verify?t=${encodeURIComponent(token)}`;
  const res = await env.MAILER.fetch('https://mailer/internal/signin', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Internal-Key': env.INTERNAL_KEY },
    body: JSON.stringify({ to: e, link }),
  });
  return res.ok ? { ok: true } : { ok: false, error: 'send_failed' };
}

export async function emailVerify(env, origin, token) {
  if (!token) return back(origin, 'expired');
  const key = `emaillink:${await sha256Hex(token)}`;
  const raw = await env.SHOWS.get(key);
  if (!raw) return back(origin, 'expired');
  try { await env.SHOWS.delete(key); } catch { /* one use, expires anyway */ }
  const { email } = JSON.parse(raw);
  return finish(env, origin, { provider: 'email', email, emailVerified: true });
}

export async function signOut(request, env, origin) {
  await endSession(env.SHOWS, readCookie(request));
  return redirect(`${origin}/director/`, clearCookie());
}
