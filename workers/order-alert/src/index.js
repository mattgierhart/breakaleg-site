// @implements BR-035 (Cast Pack): email developer@ about every Cast Pack order, free (director code) ones included.
// Stripe sends checkout.session.completed here; Stripe sends no receipt or owner email for $0 orders, and the
// dashboard does not show the custom fields (show name, group, off-book date), so this email is the order record.
//
// Bindings (wrangler.toml): EMAIL = send_email locked to one verified address. Secret: STRIPE_WEBHOOK_SECRET.
// This is a separate Worker because Pages Functions have no send_email binding.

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

// Builds the alert from a Checkout Session object. Same short order number as the thanks page (last 8, upper case).
export function orderEmail(session) {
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
    '',
    free ? 'No receipt went to the director (free order). Reply to them when the script arrives.' : 'Stripe emailed the director a receipt.',
    'Next: wait for the script email (its subject has this order number), set the show up within one working day.',
  ].join('\n');
  return { subject, text, replyTo: who.email || undefined };
}

export default {
  async fetch(request, env) {
    if (request.method !== 'POST') return new Response('Not found', { status: 404 });
    const body = await request.text();
    const ok = await verifyStripeSignature(request.headers.get('Stripe-Signature'), body, env.STRIPE_WEBHOOK_SECRET);
    if (!ok) return new Response('Bad signature', { status: 400 });

    let event;
    try { event = JSON.parse(body); } catch { return new Response('Bad JSON', { status: 400 }); }
    if (event.type !== 'checkout.session.completed') return new Response('Ignored', { status: 200 });

    const mail = orderEmail(event.data.object);
    try {
      await env.EMAIL.send({ from: FROM, to: TO, subject: mail.subject, text: mail.text, ...(mail.replyTo ? { replyTo: mail.replyTo } : {}) });
    } catch (e) {
      // 500 makes Stripe retry for up to 3 days.
      return new Response(`Email failed: ${e && e.message}`, { status: 500 });
    }
    return new Response('Sent', { status: 200 });
  },
};
