// @implements BR-037 (director portal), FEA-061: the KV data model for directors, sessions and director-owned shows.
// Contract: CONTRACT.md section 8 (v1.1). Same KV namespace as the app's read path (binding SHOWS).
// Pure logic: every function takes the KV binding; nothing here reads request data.

import { generateCode } from '../code.js';

export const SESSION_DAYS = 30;
export const SESSION_TTL = SESSION_DAYS * 24 * 3600;
export const OAUTH_TTL = 600;

const enc = new TextEncoder();

export function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function randomId(bytes = 8) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return hex(a);
}

export function randomToken(bytes = 32) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return btoa(String.fromCharCode(...a)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function sha256Hex(text) {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

export function normEmail(email) {
  const e = String(email ?? '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : '';
}

async function getJSON(kv, key) {
  const t = await kv.get(key);
  if (!t) return null;
  try { return JSON.parse(t); } catch { return null; }
}

// ---------- directors ----------

export async function getDirector(kv, id) {
  return id ? getJSON(kv, `director:${id}`) : null;
}

/**
 * Finds or creates the director for a verified sign-in. Links by provider subject first, then by verified email,
 * so a director who paid with an email and later signs in with Google on that same email sees their shows.
 * @param {{provider: string, sub?: string, email: string, emailVerified: boolean, name?: string}} who
 */
export async function upsertDirector(kv, who, now = new Date()) {
  const email = normEmail(who.email);
  let id = who.sub ? await kv.get(`director-sub:${who.provider}:${who.sub}`) : null;
  if (!id && email && who.emailVerified) id = await kv.get(`director-email:${email}`);
  let d = id ? await getDirector(kv, id) : null;
  if (!d) {
    if (!email || !who.emailVerified) return null; // never create an account on an unverified email
    d = { id: randomId(8), email, name: who.name || '', providers: {}, createdAt: now.toISOString() };
  }
  if (who.sub) d.providers = { ...(d.providers || {}), [who.provider]: who.sub };
  if (!d.name && who.name) d.name = who.name;
  await kv.put(`director:${d.id}`, JSON.stringify(d));
  if (d.email) await kv.put(`director-email:${d.email}`, d.id);
  if (who.sub) await kv.put(`director-sub:${who.provider}:${who.sub}`, d.id);
  return d;
}

// ---------- sessions ----------

export async function createSession(kv, directorId, now = new Date()) {
  const token = randomToken(32);
  await kv.put(`session:${await sha256Hex(token)}`, JSON.stringify({ directorId, createdAt: now.toISOString() }), { expirationTtl: SESSION_TTL });
  return token;
}

export async function readSession(kv, token) {
  if (!token || token.length < 20 || token.length > 100) return null;
  const s = await getJSON(kv, `session:${await sha256Hex(token)}`);
  if (!s || !s.directorId) return null;
  const created = Date.parse(s.createdAt);
  if (Number.isFinite(created) && Date.now() - created > SESSION_TTL * 1000) return null;
  return getDirector(kv, s.directorId);
}

export async function endSession(kv, token) {
  if (!token) return;
  try { await kv.delete(`session:${await sha256Hex(token)}`); } catch { /* best effort */ }
}

// ---------- shows ----------

export async function getShow(kv, showId) {
  return showId ? getJSON(kv, `show:${showId}`) : null;
}

export async function putShow(kv, show) {
  await kv.put(`show:${show.id}`, JSON.stringify(show));
}

export async function ownedShowIds(kv, email) {
  const list = await getJSON(kv, `owner:${normEmail(email)}`);
  return Array.isArray(list) ? list : [];
}

export async function addOwnedShow(kv, email, showId) {
  const e = normEmail(email);
  if (!e) return;
  const list = await ownedShowIds(kv, e);
  if (!list.includes(showId)) list.push(showId);
  await kv.put(`owner:${e}`, JSON.stringify(list));
}

/** A director may see a show if they own it by id or by email. */
export function canManage(director, show) {
  if (!director || !show) return false;
  if (show.owner && show.owner === director.id) return true;
  return Boolean(show.ownerEmail && director.email && show.ownerEmail === director.email);
}

/** Shows tied to a director id (bought while signed in: client_reference_id), whatever email they paid with. */
export async function idShowIds(kv, directorId) {
  const list = directorId ? await getJSON(kv, `owner-id:${directorId}`) : null;
  return Array.isArray(list) ? list : [];
}

export async function addIdShow(kv, directorId, showId) {
  if (!directorId) return;
  const list = await idShowIds(kv, directorId);
  if (!list.includes(showId)) list.push(showId);
  await kv.put(`owner-id:${directorId}`, JSON.stringify(list));
}

export async function listShowsFor(kv, director) {
  const ids = [...new Set([...(await idShowIds(kv, director.id)), ...(await ownedShowIds(kv, director.email))])];
  const shows = [];
  for (const id of ids) {
    const s = await getShow(kv, id);
    if (s && canManage(director, s)) shows.push(s);
  }
  return shows;
}

/** Status the portal shows. Old records (v1, made with the tool) have no status and are live. */
export function statusOf(show, now = new Date()) {
  if (show.revoked) return 'revoked';
  if (show.endsAt && Number.isFinite(Date.parse(show.endsAt)) && now.getTime() >= Date.parse(show.endsAt)) return 'ended';
  return show.status || 'live';
}

/** Mints a code that is not in use yet. */
export async function freshCode(kv, makeCode = generateCode) {
  for (let i = 0; i < 20; i++) {
    const code = makeCode();
    if (!(await kv.get(`code:${code}`))) return code;
  }
  throw new Error('could not find a free code');
}

/**
 * Creates a show waiting for its script (order webhook, or "New show" without payment in tests).
 * Idempotent per order id.
 */
export async function createShow(kv, { name, partner = '', offBook = '', ownerEmail, owner, orderId }, { now = new Date(), makeCode } = {}) {
  if (orderId) {
    const existing = await kv.get(`order:${orderId}`);
    if (existing) return getShow(kv, existing);
  }
  const id = randomId(8);
  const code = await freshCode(kv, makeCode);
  const show = {
    id, name: String(name || 'New show').slice(0, 120), partner: String(partner || '').slice(0, 120), code, version: 0,
    createdAt: now.toISOString(), updatedAt: now.toISOString(), endsAt: null, revoked: false,
    status: 'awaiting_script', owner: owner || null, ownerEmail: normEmail(ownerEmail) || null,
    orderId: orderId || null, offBook: String(offBook || '').slice(0, 60),
  };
  await putShow(kv, show);
  await kv.put(`code:${code}`, id);
  if (orderId) await kv.put(`order:${orderId}`, id);
  if (show.ownerEmail) await addOwnedShow(kv, show.ownerEmail, id);
  if (show.owner) await addIdShow(kv, show.owner, id);
  return show;
}

// ---------- sign-in state (OAuth) ----------

export async function saveOAuthState(kv, state, data) {
  await kv.put(`oauth:${state}`, JSON.stringify(data), { expirationTtl: OAUTH_TTL });
}

export async function takeOAuthState(kv, state) {
  if (!state || !/^[A-Za-z0-9_-]{16,100}$/.test(state)) return null;
  const data = await getJSON(kv, `oauth:${state}`);
  if (data) { try { await kv.delete(`oauth:${state}`); } catch { /* expires anyway */ } }
  return data;
}
