// @implements BR-035 (Cast Pack): email developer@ about every Cast Pack order, free (director code) ones included.
// Stripe sends checkout.session.completed here; Stripe sends no receipt or owner email for $0 orders, and the
// dashboard does not show the custom fields (show name, group, off-book date), so this email is the order record.
//
// Bindings (wrangler.toml): EMAIL = send_email locked to one verified address. Secret: STRIPE_WEBHOOK_SECRET.
// This is a separate Worker because Pages Functions have no send_email binding.
//
// Director portal (BR-037, CONTRACT.md section 8): with the SHOWS KV binding, every order also creates the director's
// show (status awaiting_script, idempotent per order), so it is waiting in My shows at break-a-leg.app/director/.
// The site calls two internal routes through a service binding (MAILER), guarded by the shared secret INTERNAL_KEY:
//   POST /internal/upload  tells developer@ that a director uploaded a PDF, Word file or photos to set up.
//   POST /internal/signin  emails a director their sign-in link. Needs SIGNIN_EMAIL, a send_email binding that may
//                          send to any address (Cloudflare Email Service, Workers Paid). Off until that is set up.

import { createShow, getDirector } from '../../../functions/_lib/director/store.js';
import { displayCode } from '../../../functions/_lib/code.js';

const TOLERANCE_SECONDS = 300;
const ACCOUNT = 'acct_1UklIrL4cqQc6UTX';
export const FROM = { email: 'orders@break-a-leg.app', name: 'Break a Leg orders' };
export const TO = 'developer@gearheartai.org';

const enc = new TextEncoder();

function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export async function sign(secret, timestamp, body) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(`${timestamp}.${body}`)));
}

// Stripe-Signature: t=<unix>,v1=<hex>[,v1=<hex>...]. Returns true only for a fresh, matching v1 signature.
export async function verifyStripeSignature(header, body, secret, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!header || !secret) return false;
  let t = null;
  const v1 = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't') t = Number(v);
    else if (k === 'v1') v1.push(v);
  }
  if (!Number.isFinite(t) || v1.length === 0) return false;
  if (Math.abs(nowSeconds - t) > TOLERANCE_SECONDS) return false;
  const expected = await sign(secret, t, body);
  return v1.some((s) => safeEqual(s, expected));
}

function field(session, key) {
  const f = (session.custom_fields || []).find((x) => x.key === key);
  return (f && f.text && f.text.value) || '';
}

function money(cents, currency) {
  return `${(cents / 100).toFixed(2)} ${String(currency || 'usd').toUpperCase()}`;
}

/** Creates (or finds, on a Stripe retry) the show for this order. client_reference_id = d_<director id> from the portal. */
export async function fulfil(kv, session) {
  const ref = String(session.client_reference_id || '');
  let owner = null;
  if (/^d_[0-9a-f]{16}$/.test(ref)) {
    const d = await getDirector(kv, ref.slice(2));
    if (d) owner = d.id;
  }
  return createShow(kv, {
    name: field(session, 'showname') || 'New show', partner: field(session, 'groupname'), offBook: field(session, 'offbookdate'),
    ownerEmail: (session.customer_details && session.customer_details.email) || '', owner, orderId: session.id,
  });
}

// Builds the alert from a Checkout Session object. Same short order number as the thanks page (last 8, upper case).
export function orderEmail(session, created = null) {
  const short = String(session.id).slice(-8).toUpperCase();
  const show = field(session, 'showname') || '(no show name)';
  const group = field(session, 'groupname');
  const offBook = field(session, 'offbookdate');
  const total = session.amount_total ?? 0;
  const discount = (session.total_details && session.total_details.amount_discount) || 0;
  const free = total === 0;
  const who = session.customer_details || {};
  const live = session.livemode !== false;
  const base = `https://dashboard.stripe.com/${ACCOUNT}${live ? '' : '/test'}`;
  const link = session.payment_intent
    ? `${base}/payments/${session.payment_intent}`
    : session.customer ? `${base}/customers/${session.customer}` : `${base}/checkout/sessions`;

  const subject = `${live ? '' : '[TEST] '}Cast Pack order ${short}: ${show}${group ? ` (${group})` : ''}, ${free ? 'FREE with code' : money(total, session.currency)}`;
  const text = [
    `New Cast Pack order ${short}.`,
    '',
    `Show: ${show}`,
    `Group: ${group || '-'}`,
    `Off-book date: ${offBook || '-'}`,
    '',
    `Director: ${who.name || '-'}`,
    `Email: ${who.email || '-'}`,
    '',
    `Paid: ${money(total, session.currency)}${discount ? ` (discount ${money(discount, session.currency)})` : ''}`,
    `Payment status: ${session.payment_status || '-'}`,
    `Order id: ${session.id}`,
    `Stripe: ${link}`,
    ...(created ? ['', `Show code: ${displayCode(created.code)} (works once the script is set up)`, `Show id: ${created.id}`,
      `The show is waiting in the director's My shows (break-a-leg.app/director/) for their upload.`] : []),
    '',
    free ? 'No receipt went to the director (free order). Reply to them when the script arrives.' : 'Stripe emailed the director a receipt.',
    'Next: wait for the script email (its subject has this order number), set the show up within one working day.',
  ].join('\n');
  return { subject, text, replyTo: who.email || undefined };
}

function safeKeyEqual(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.length >= 16 && safeEqual(a, b);
}

const clean = (s, n = 200) => String(s ?? '').replace(/[\r\n]+/g, ' ').slice(0, n);

export function uploadEmail(body) {
  const files = Array.isArray(body.files) ? body.files : [];
  return {
    subject: `Script upload to set up: ${clean(body.name, 120)} (${files.length} file${files.length === 1 ? '' : 's'})`,
    text: [
      `A director uploaded files for their show. Set it up within one working day.`, '',
      `Show: ${clean(body.name, 120)}`, `Show id: ${clean(body.showId, 40)}`, `Code: ${clean(body.code, 20)}`, `Director: ${clean(body.director, 200)}`, '',
      ...files.map((f) => `- ${clean(f.name, 120)} (${clean(f.kind, 10)}, ${Math.round((Number(f.size) || 0) / 1024)} KB)`), '',
      `Files: node tools/castpack.mjs queue  then  download --show ${clean(body.showId, 40)}`,
    ].join('\n'),
  };
}

export function signinEmail(link) {
  return {
    subject: 'Your Break a Leg sign-in link',
    text: [
      'Tap this link to sign in to your shows on Break a Leg:', '', link, '',
      'It works once, for 15 minutes. If you did not ask for it, ignore this email.', '', 'Break a Leg · break-a-leg.app',
    ].join('\n'),
  };
}

async function internal(request, env, path) {
  if (!safeKeyEqual(request.headers.get('X-Internal-Key'), env.INTERNAL_KEY)) return new Response('Forbidden', { status: 403 });
  let body;
  try { body = await request.json(); } catch { return new Response('Bad JSON', { status: 400 }); }
  try {
    if (path === '/internal/upload') {
      const m = uploadEmail(body);
      await env.EMAIL.send({ from: FROM, to: TO, subject: m.subject, text: m.text });
      return new Response('Sent', { status: 200 });
    }
    if (path === '/internal/signin') {
      if (!env.SIGNIN_EMAIL) return new Response('Sign-in email not set up', { status: 503 });
      const link = String(body.link || '');
      const to = String(body.to || '');
      if (!/^https:\/\/break-a-leg\.app\/auth\/email\/verify\?t=[A-Za-z0-9_-]+$/.test(link) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
        return new Response('Bad request', { status: 400 });
      }
      const m = signinEmail(link);
      await env.SIGNIN_EMAIL.send({ from: { email: 'signin@break-a-leg.app', name: 'Break a Leg' }, to, subject: m.subject, text: m.text });
      return new Response('Sent', { status: 200 });
    }
  } catch (e) {
    return new Response(`Email failed: ${e && e.message}`, { status: 502 });
  }
  return new Response('Not found', { status: 404 });
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (request.method === 'POST' && path.startsWith('/internal/')) return internal(request, env, path);
    if (request.method !== 'POST') return new Response('Not found', { status: 404 });
    const body = await request.text();
    const ok = await verifyStripeSignature(request.headers.get('Stripe-Signature'), body, env.STRIPE_WEBHOOK_SECRET);
    if (!ok) return new Response('Bad signature', { status: 400 });

    let event;
    try { event = JSON.parse(body); } catch { return new Response('Bad JSON', { status: 400 }); }
    if (event.type !== 'checkout.session.completed') return new Response('Ignored', { status: 200 });

    let show = null;
    if (env.SHOWS) {
      try { show = await fulfil(env.SHOWS, event.data.object); } catch (e) {
        return new Response(`Show not created: ${e && e.message}`, { status: 500 }); // Stripe retries; fulfil is idempotent
      }
    }
    const mail = orderEmail(event.data.object, show);
    try {
      await env.EMAIL.send({ from: FROM, to: TO, subject: mail.subject, text: mail.text, ...(mail.replyTo ? { replyTo: mail.replyTo } : {}) });
    } catch (e) {
      // 500 makes Stripe retry for up to 3 days.
      return new Response(`Email failed: ${e && e.message}`, { status: 500 });
    }
    return new Response('Sent', { status: 200 });
  },
};
