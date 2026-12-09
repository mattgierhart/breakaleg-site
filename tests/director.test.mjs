// @verifies BR-037, FEA-061 (director portal): data model, sign-in, show API. CONTRACT.md section 8.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeKV } from './helpers/fake-kv.mjs';
import {
  upsertDirector, createSession, readSession, createShow, getShow, listShowsFor, canManage, statusOf, takeOAuthState, saveOAuthState,
} from '../functions/_lib/director/store.js';
import { checkScript } from '../functions/_lib/director/script.js';
import { publishScript, queueUploads, editShow, summary, clearQueue, kindOf } from '../functions/_lib/director/shows.js';
import { handleDirectorApi, checkoutUrl } from '../functions/_lib/director/api.js';
import { handleAuth } from '../functions/_lib/director/routes.js';
import { providers, decodeJwtPayload, appleClientSecret, COOKIE } from '../functions/_lib/director/auth.js';
import { handleShowApi } from '../functions/_lib/lookup.js';
import { normaliseCode } from '../functions/_lib/code.js';

const SITE = 'https://break-a-leg.app';
const NOW = new Date('2026-12-10T12:00:00Z');

export function script({ lineageID = 'lin-1', title = 'The Lighthouse Cat', scenes = 2, characters = 3 } = {}) {
  return JSON.stringify({
    format: 'breakaleg-script', formatVersion: 1, lineageID, title,
    history: { asPrinted: { id: lineageID, title, scenes: Array.from({ length: scenes }, (_, i) => ({ n: i })), characters: Array.from({ length: characters }, (_, i) => ({ n: i })) }, edits: [], versions: [] },
  });
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (claims) => `${b64({ alg: 'RS256' })}.${b64(claims)}.sig`;

async function signedIn(kv, email = 'dana@example.com') {
  const d = await upsertDirector(kv, { provider: 'google', sub: 'g-1', email, emailVerified: true, name: 'Dana' });
  const token = await createSession(kv, d.id);
  return { d, cookie: `${COOKIE}=${token}` };
}

function api(kv, path, { method = 'GET', cookie, body, origin = SITE, env = {} } = {}) {
  const headers = new Headers();
  if (cookie) headers.set('Cookie', cookie);
  if (origin && method !== 'GET') headers.set('Origin', origin);
  let payload = body;
  if (body && !(body instanceof FormData)) { headers.set('Content-Type', 'application/json'); payload = JSON.stringify(body); }
  const req = new Request(`${SITE}/api/director/${path}`, { method, headers, body: payload });
  return handleDirectorApi(req, path.split('/').filter(Boolean), { SHOWS: kv, ...env }, { now: NOW });
}

// ---------- store ----------

test('upsertDirector: never creates an account on an unverified email', async () => {
  const kv = new FakeKV();
  assert.equal(await upsertDirector(kv, { provider: 'google', sub: 'x', email: 'a@b.com', emailVerified: false }), null);
  assert.equal(kv.map.size, 0);
});

test('upsertDirector: Google then Apple on the same verified email is one director', async () => {
  const kv = new FakeKV();
  const a = await upsertDirector(kv, { provider: 'google', sub: 'g', email: 'Dana@Example.com', emailVerified: true });
  const b = await upsertDirector(kv, { provider: 'apple', sub: 'ap', email: 'dana@example.com', emailVerified: true });
  assert.equal(a.id, b.id);
  assert.deepEqual(b.providers, { google: 'g', apple: 'ap' });
  // Apple hides the email on later sign-ins: the subject alone finds the director.
  const c = await upsertDirector(kv, { provider: 'apple', sub: 'ap', email: '', emailVerified: false });
  assert.equal(c.id, a.id);
});

test('sessions: stored hashed with a 30-day expiry, unknown tokens fail', async () => {
  const kv = new FakeKV();
  const d = await upsertDirector(kv, { provider: 'email', email: 'a@b.com', emailVerified: true });
  const token = await createSession(kv, d.id);
  assert.ok(![...kv.map.keys()].some((k) => k.includes(token)), 'raw token never stored');
  const key = [...kv.map.keys()].find((k) => k.startsWith('session:'));
  assert.equal(kv.options[key].expirationTtl, 30 * 24 * 3600);
  assert.equal((await readSession(kv, token)).id, d.id);
  assert.equal(await readSession(kv, 'x'.repeat(43)), null);
});

test('oauth state is one use', async () => {
  const kv = new FakeKV();
  await saveOAuthState(kv, 'state-0123456789abcdef', { provider: 'google' });
  assert.deepEqual(await takeOAuthState(kv, 'state-0123456789abcdef'), { provider: 'google' });
  assert.equal(await takeOAuthState(kv, 'state-0123456789abcdef'), null);
});

test('createShow: valid unused code, awaiting script, idempotent per order, listed for owner', async () => {
  const kv = new FakeKV();
  const s = await createShow(kv, { name: 'Annie Jr', ownerEmail: 'Dana@example.com', orderId: 'cs_1' }, { now: NOW });
  assert.equal(normaliseCode(s.code), s.code);
  assert.equal(s.status, 'awaiting_script');
  assert.equal(await kv.get(`code:${s.code}`), s.id);
  const again = await createShow(kv, { name: 'Annie Jr', ownerEmail: 'dana@example.com', orderId: 'cs_1' });
  assert.equal(again.id, s.id);
  const d = await upsertDirector(kv, { provider: 'email', email: 'dana@example.com', emailVerified: true });
  assert.deepEqual((await listShowsFor(kv, d)).map((x) => x.id), [s.id]);
});

test('createShow with a director id: listed even when they paid with another email', async () => {
  const kv = new FakeKV();
  const d = await upsertDirector(kv, { provider: 'apple', sub: 's', email: 'x@privaterelay.appleid.com', emailVerified: true });
  const s = await createShow(kv, { name: 'Matilda', ownerEmail: 'other@example.com', owner: d.id, orderId: 'cs_2' });
  assert.deepEqual((await listShowsFor(kv, d)).map((x) => x.id), [s.id]);
  assert.equal(canManage({ id: 'someone', email: 'z@z.com' }, s), false);
});

test('a show waiting for its script is not live to families (404)', async () => {
  const kv = new FakeKV();
  const s = await createShow(kv, { name: 'Annie Jr', ownerEmail: 'dana@example.com' });
  const res = await handleShowApi(new Request(`${SITE}/api/show/${s.code}`), s.code, { SHOWS: kv });
  assert.equal(res.status, 404);
  await publishScript(kv, s, script(), { now: NOW });
  const ok = await handleShowApi(new Request(`${SITE}/api/show/${s.code}`), s.code, { SHOWS: kv });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.show.version, 1);
  assert.equal(body.script.lineageID, 'lin-1');
});

// ---------- scripts and uploads ----------

test('checkScript rejects other files with a plain message', () => {
  assert.throws(() => checkScript('%PDF-1.7'), { code: 'not_breakaleg' });
  assert.throws(() => checkScript(JSON.stringify({ format: 'breakaleg-script', formatVersion: 1 })), { code: 'not_breakaleg' });
  assert.equal(checkScript(script({ scenes: 4, characters: 7 })).scenes, 4);
});

test('publishScript: same script updates in place, a different draft is refused', async () => {
  const kv = new FakeKV();
  let s = await createShow(kv, { name: 'New show', ownerEmail: 'dana@example.com' });
  s = await publishScript(kv, s, script(), { now: NOW });
  assert.equal(s.name, 'The Lighthouse Cat');
  s = await publishScript(kv, s, script(), { now: NOW });
  assert.equal(s.version, 2);
  await assert.rejects(publishScript(kv, s, script({ lineageID: 'lin-2' })), { code: 'new_draft' });
  const forced = await publishScript(kv, s, script({ lineageID: 'lin-2' }), { allowNewDraft: true });
  assert.equal(forced.lineageID, 'lin-2');
});

test('queueUploads: PDF/Word/photos stored, show set up, queue indexed; clearQueue removes them', async () => {
  const kv = new FakeKV();
  let s = await createShow(kv, { name: 'Annie Jr', ownerEmail: 'dana@example.com' });
  const bytes = new TextEncoder().encode('%PDF-1.7 fake').buffer;
  const r = await queueUploads(kv, s, [{ name: 'annie.pdf', type: 'application/pdf', bytes }, { name: 'p1.JPG', type: '', bytes }], { now: NOW });
  s = r.show;
  assert.equal(s.status, 'setting_up');
  assert.deepEqual(s.uploads.map((u) => u.kind), ['pdf', 'photo']);
  assert.ok(kv.map.get(`upload:${s.id}:2`));
  assert.deepEqual(JSON.parse(await kv.get('queue-index')), [s.id]);
  await assert.rejects(queueUploads(kv, s, [{ name: 'x.zip', type: 'application/zip', bytes }]), { code: 'bad_type' });
  s = await clearQueue(kv, s);
  assert.equal(kv.map.get(`upload:${s.id}:1`), undefined);
  assert.deepEqual(JSON.parse(await kv.get('queue-index')), []);
  assert.equal(kindOf('Script.docx', ''), 'word');
});

test('editShow: end date keeps the code working through that whole US day', async () => {
  const kv = new FakeKV();
  const s = await createShow(kv, { name: 'Annie Jr', ownerEmail: 'dana@example.com' });
  const e = await editShow(kv, s, { name: ' Annie Jr. ', endsOn: '2027-03-16' });
  assert.equal(e.name, 'Annie Jr.');
  assert.equal(e.endsAt, '2027-03-17T09:59:59.000Z');
  assert.equal(statusOf(e, new Date('2027-03-17T09:00:00Z')), 'awaiting_script');
  assert.equal(statusOf(e, new Date('2027-03-17T10:00:00Z')), 'ended');
  await assert.rejects(editShow(kv, s, { endsOn: 'March 16' }), { code: 'bad_date' });
});

// ---------- API ----------

test('API: signed out gets 401 with the sign-in choices', async () => {
  const res = await api(new FakeKV(), 'me', { env: { GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 's' } });
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: 'signed_out', providers: { google: true, apple: false, email: false } });
});

test('API: me lists only my shows, with code, link and downloads, and a checkout link tied to me', async () => {
  const kv = new FakeKV();
  const { d, cookie } = await signedIn(kv);
  const mine = await createShow(kv, { name: 'Annie Jr', ownerEmail: 'dana@example.com' });
  await createShow(kv, { name: 'Not mine', ownerEmail: 'sam@example.com' });
  await kv.put(`count:${mine.id}`, '12');
  const body = await (await api(kv, 'me', { cookie })).json();
  assert.equal(body.shows.length, 1);
  const s = body.shows[0];
  assert.equal(s.name, 'Annie Jr');
  assert.equal(s.downloads, 12);
  assert.equal(s.code, `${mine.code.slice(0, 4)}-${mine.code.slice(4)}`);
  assert.equal(s.link, `${SITE}/show/${mine.code}`);
  assert.equal(body.newShowUrl, checkoutUrl(d));
  assert.match(body.newShowUrl, new RegExp(`client_reference_id=d_${d.id}`));
  assert.match(body.newShowUrl, /prefilled_email=dana%40example.com/);
});

test('API: someone else\'s show is 404, not 403', async () => {
  const kv = new FakeKV();
  const { cookie } = await signedIn(kv);
  const other = await createShow(kv, { name: 'Not mine', ownerEmail: 'sam@example.com' });
  assert.equal((await api(kv, `shows/${other.id}`, { cookie })).status, 404);
});

test('API: changes need the same origin', async () => {
  const kv = new FakeKV();
  const { cookie } = await signedIn(kv);
  const s = await createShow(kv, { name: 'Annie Jr', ownerEmail: 'dana@example.com' });
  const res = await api(kv, `shows/${s.id}`, { method: 'PATCH', cookie, body: { name: 'Hacked' }, origin: 'https://evil.example' });
  assert.equal(res.status, 403);
  const ok = await api(kv, `shows/${s.id}`, { method: 'PATCH', cookie, body: { name: 'Annie Jr.' } });
  assert.equal((await ok.json()).show.name, 'Annie Jr.');
});

test('API: upload a .breakaleg (rights box required) makes the code live', async () => {
  const kv = new FakeKV();
  const { cookie } = await signedIn(kv);
  const s = await createShow(kv, { name: 'Annie Jr', ownerEmail: 'dana@example.com' });
  const form = () => { const f = new FormData(); f.set('file', new File([script()], 'annie.breakaleg')); return f; };
  const noRights = await api(kv, `shows/${s.id}/script`, { method: 'POST', cookie, body: form() });
  assert.equal(noRights.status, 400);
  assert.equal((await noRights.json()).error, 'rights');
  const f = form(); f.set('rights', 'yes');
  const res = await api(kv, `shows/${s.id}/script`, { method: 'POST', cookie, body: f });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.show.status, 'live');
  assert.equal(body.show.scenes, 2);
});

test('API: PDF upload goes to the set-up queue and tells the team', async () => {
  const kv = new FakeKV();
  const { cookie } = await signedIn(kv);
  const s = await createShow(kv, { name: 'Annie Jr', ownerEmail: 'dana@example.com' });
  const sent = [];
  const MAILER = { fetch: async (url, init) => { sent.push({ url, init }); return new Response('ok'); } };
  const f = new FormData(); f.set('rights', 'yes'); f.append('files', new File(['%PDF-1.7'], 'annie.pdf', { type: 'application/pdf' }));
  const res = await api(kv, `shows/${s.id}/uploads`, { method: 'POST', cookie, body: f, env: { MAILER, INTERNAL_KEY: 'k' } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).show.status, 'setting_up');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://mailer/internal/upload');
  assert.equal(new Headers(sent[0].init.headers).get('X-Internal-Key'), 'k');
});

test('summary never includes the script or uploads\' bytes', async () => {
  const kv = new FakeKV();
  let s = await createShow(kv, { name: 'Annie Jr', ownerEmail: 'dana@example.com' });
  s = await publishScript(kv, s, script());
  const sum = await summary(kv, s);
  assert.equal(JSON.stringify(sum).includes('asPrinted'), false);
  assert.equal('ownerEmail' in sum, false);
});

// ---------- sign-in ----------

const GOOGLE = { GOOGLE_CLIENT_ID: 'gid.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'gsecret' };

test('providers: only configured ones are offered', () => {
  assert.deepEqual(providers({}), { google: false, apple: false, email: false });
  assert.deepEqual(providers({ ...GOOGLE }), { google: true, apple: false, email: false });
});

test('Google: start redirects with PKCE and state; callback signs in and sets an HttpOnly cookie', async () => {
  const kv = new FakeKV();
  const env = { SHOWS: kv, ...GOOGLE };
  const start = await handleAuth(new Request(`${SITE}/auth/google/start`), ['google', 'start'], env);
  assert.equal(start.status, 302);
  const loc = new URL(start.headers.get('Location'));
  assert.equal(loc.host, 'accounts.google.com');
  assert.equal(loc.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(loc.searchParams.get('redirect_uri'), `${SITE}/auth/google/callback`);
  const state = loc.searchParams.get('state');
  const nonce = loc.searchParams.get('nonce');
  let tokenBody;
  const fetch = async (url, init) => {
    assert.equal(url, 'https://oauth2.googleapis.com/token');
    tokenBody = new URLSearchParams(init.body);
    return Response.json({ id_token: jwt({ iss: 'https://accounts.google.com', aud: GOOGLE.GOOGLE_CLIENT_ID, sub: '123', email: 'dana@gmail.com', email_verified: true, name: 'Dana', nonce, exp: Math.floor(Date.now() / 1000) + 300 }) });
  };
  const cb = await handleAuth(new Request(`${SITE}/auth/google/callback?state=${state}&code=abc`), ['google', 'callback'], env, { fetch });
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get('Location'), `${SITE}/director/`);
  assert.ok(tokenBody.get('code_verifier'));
  const cookie = cb.headers.get('Set-Cookie');
  assert.match(cookie, /^bal_dir=.+; Path=\/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax$/);
  const me = await (await api(kv, 'me', { cookie: cookie.split(';')[0] })).json();
  assert.equal(me.director.email, 'dana@gmail.com');
  // The state was used up: replaying the callback fails.
  const replay = await handleAuth(new Request(`${SITE}/auth/google/callback?state=${state}&code=abc`), ['google', 'callback'], env, { fetch });
  assert.equal(replay.headers.get('Location'), `${SITE}/director/?signin=expired`);
});

test('Google: wrong audience or nonce is refused', async () => {
  const kv = new FakeKV();
  const env = { SHOWS: kv, ...GOOGLE };
  const start = await handleAuth(new Request(`${SITE}/auth/google/start`), ['google', 'start'], env);
  const state = new URL(start.headers.get('Location')).searchParams.get('state');
  const fetch = async () => Response.json({ id_token: jwt({ iss: 'https://accounts.google.com', aud: 'someone-else', sub: '1', email: 'a@b.com', email_verified: true, nonce: 'n', exp: 9e9 }) });
  const cb = await handleAuth(new Request(`${SITE}/auth/google/callback?state=${state}&code=abc`), ['google', 'callback'], env, { fetch });
  assert.equal(cb.headers.get('Location'), `${SITE}/director/?signin=failed`);
  assert.equal(cb.headers.get('Set-Cookie'), null);
});

test('Apple: client secret is an ES256 JWT for the Services ID; callback signs in', async () => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64');
  const APPLE = { APPLE_CLIENT_ID: 'app.break-a-leg.signin', APPLE_TEAM_ID: 'TEAM123456', APPLE_KEY_ID: 'KEY1234567', APPLE_PRIVATE_KEY: `-----BEGIN PRIVATE KEY-----\n${pkcs8}\n-----END PRIVATE KEY-----` };
  const secret = await appleClientSecret(APPLE, 1000);
  const [h, b, sig] = secret.split('.');
  assert.deepEqual(decodeJwtPayload(`x.${h}.y`), { alg: 'ES256', kid: 'KEY1234567' });
  assert.equal(decodeJwtPayload(secret).sub, 'app.break-a-leg.signin');
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pair.publicKey, Buffer.from(sig, 'base64url'), new TextEncoder().encode(`${h}.${b}`));
  assert.equal(ok, true);

  const kv = new FakeKV();
  const env = { SHOWS: kv, ...APPLE };
  const start = await handleAuth(new Request(`${SITE}/auth/apple/start`), ['apple', 'start'], env);
  const loc = new URL(start.headers.get('Location'));
  assert.equal(loc.searchParams.get('response_mode'), 'form_post');
  const fetch = async () => Response.json({ id_token: jwt({ iss: 'https://appleid.apple.com', aud: APPLE.APPLE_CLIENT_ID, sub: 'a.1', email: 'dana@icloud.com', email_verified: 'true', nonce: loc.searchParams.get('nonce'), exp: Math.floor(Date.now() / 1000) + 300 }) });
  const form = new FormData();
  form.set('state', loc.searchParams.get('state')); form.set('code', 'c'); form.set('user', JSON.stringify({ name: { firstName: 'Dana', lastName: 'Lee' } }));
  const cb = await handleAuth(new Request(`${SITE}/auth/apple/callback`, { method: 'POST', body: form }), ['apple', 'callback'], env, { fetch });
  assert.equal(cb.headers.get('Location'), `${SITE}/director/`);
  const me = await (await api(kv, 'me', { cookie: cb.headers.get('Set-Cookie').split(';')[0] })).json();
  assert.deepEqual(me.director, { email: 'dana@icloud.com', name: 'Dana Lee' });
});

test('email link: sends once a minute, GET only shows a button, POST signs in once', async () => {
  const kv = new FakeKV();
  const sent = [];
  const env = { SHOWS: kv, INTERNAL_KEY: 'k', EMAIL_SIGNIN: 'on', MAILER: { fetch: async (url, init) => { sent.push(JSON.parse(init.body)); return new Response('ok'); } } };
  const post = (body) => handleAuth(new Request(`${SITE}/auth/email/start`, { method: 'POST', headers: { Origin: SITE, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), ['email', 'start'], env);
  assert.equal((await post({ email: 'nope' })).status, 400);
  assert.equal((await post({ email: 'Dana@Example.com' })).status, 200);
  assert.equal((await (await post({ email: 'dana@example.com' })).json()).error, 'too_soon');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'dana@example.com');
  const t = new URL(sent[0].link).searchParams.get('t');
  const page = await handleAuth(new Request(sent[0].link), ['email', 'verify'], env);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /method="post"/);
  const form = new FormData(); form.set('t', t);
  const verify = () => handleAuth(new Request(`${SITE}/auth/email/verify`, { method: 'POST', headers: { Origin: SITE }, body: form }), ['email', 'verify'], env);
  const done = await verify();
  assert.equal(done.headers.get('Location'), `${SITE}/director/`);
  assert.ok(done.headers.get('Set-Cookie'));
  assert.equal((await verify()).headers.get('Location'), `${SITE}/director/?signin=expired`);
});

test('sign out ends the session', async () => {
  const kv = new FakeKV();
  const { cookie } = await signedIn(kv);
  const res = await handleAuth(new Request(`${SITE}/auth/logout`, { method: 'POST', headers: { Origin: SITE, Cookie: cookie } }), ['logout'], { SHOWS: kv });
  assert.match(res.headers.get('Set-Cookie'), /Max-Age=0/);
  assert.equal((await api(kv, 'me', { cookie })).status, 401);
});

test('providers not configured are 404', async () => {
  const res = await handleAuth(new Request(`${SITE}/auth/google/start`), ['google', 'start'], { SHOWS: new FakeKV() });
  assert.equal(res.status, 404);
});
