// @verifies BR-035: Cast Pack order alert Worker (signature check, email content, free orders included).
import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { sign, verifyStripeSignature, orderEmail, TO } from '../workers/order-alert/src/index.js';

const SECRET = 'whsec_test_secret';
const now = () => Math.floor(Date.now() / 1000);

function session(over = {}) {
  return {
    id: 'cs_live_b0dqHUWXt52LbUOZTfzxahZ9IIAC3eEuD3iEc5jnZbwLVEcbEeHHYrhRXW', livemode: true,
    amount_total: 0, currency: 'usd', payment_status: 'no_payment_required', payment_intent: null, customer: 'cus_123',
    total_details: { amount_discount: 1900 },
    customer_details: { name: 'Test Director', email: 'director@example.com' },
    custom_fields: [
      { key: 'showname', text: { value: 'The Grinch' } },
      { key: 'groupname', text: { value: 'KidStage' } },
      { key: 'offbookdate', text: { value: 'Jan 10' } },
    ],
    ...over,
  };
}

async function signedRequest(event, { secret = SECRET, t = now() } = {}) {
  const body = JSON.stringify(event);
  const v1 = await sign(secret, t, body);
  return new Request('https://x.workers.dev/', { method: 'POST', body, headers: { 'Stripe-Signature': `t=${t},v1=${v1}` } });
}

function fakeEnv() {
  const sent = [];
  return { sent, STRIPE_WEBHOOK_SECRET: SECRET, EMAIL: { send: async (m) => { sent.push(m); return { messageId: '1' }; } } };
}

test('signature: accepts a fresh match, rejects wrong secret, stale time, missing header', async () => {
  const body = '{"a":1}';
  const t = now();
  const good = `t=${t},v1=${await sign(SECRET, t, body)}`;
  assert.equal(await verifyStripeSignature(good, body, SECRET), true);
  assert.equal(await verifyStripeSignature(good, body + ' ', SECRET), false);
  assert.equal(await verifyStripeSignature(good, body, 'whsec_other'), false);
  const old = t - 600;
  assert.equal(await verifyStripeSignature(`t=${old},v1=${await sign(SECRET, old, body)}`, body, SECRET), false);
  assert.equal(await verifyStripeSignature(null, body, SECRET), false);
  assert.equal(await verifyStripeSignature(good, body, undefined), false);
});

test('free order email: order number matches the thanks page, fields, FREE, no-receipt note', () => {
  const m = orderEmail(session());
  assert.match(m.subject, /^Cast Pack order HHYRHRXW: The Grinch \(KidStage\), FREE with code$/);
  for (const t of ['Show: The Grinch', 'Group: KidStage', 'Off-book date: Jan 10', 'Director: Test Director',
    'director@example.com', 'discount 19.00 USD', 'No receipt went to the director', '/customers/cus_123']) {
    assert.ok(m.text.includes(t), t);
  }
  assert.equal(m.replyTo, 'director@example.com');
});

test('paid order email: amount and payment link; test mode is labelled', () => {
  const m = orderEmail(session({ amount_total: 1900, payment_status: 'paid', payment_intent: 'pi_9', total_details: { amount_discount: 0 } }));
  assert.match(m.subject, /19\.00 USD$/);
  assert.ok(m.text.includes('/payments/pi_9'));
  assert.ok(m.text.includes('Stripe emailed the director a receipt'));
  assert.match(orderEmail(session({ livemode: false })).subject, /^\[TEST\] /);
  assert.ok(orderEmail(session({ custom_fields: [] })).subject.includes('(no show name)'));
});

test('worker: sends one email for checkout.session.completed, to developer@ only', async () => {
  const env = fakeEnv();
  const res = await worker.fetch(await signedRequest({ type: 'checkout.session.completed', data: { object: session() } }), env);
  assert.equal(res.status, 200);
  assert.equal(env.sent.length, 1);
  assert.equal(env.sent[0].to, TO);
  assert.equal(env.sent[0].from.email, 'orders@break-a-leg.app');
});

test('worker: bad signature 400, other events ignored, GET 404, email failure 500 so Stripe retries', async () => {
  const env = fakeEnv();
  const ev = { type: 'checkout.session.completed', data: { object: session() } };
  assert.equal((await worker.fetch(await signedRequest(ev, { secret: 'whsec_wrong' }), env)).status, 400);
  assert.equal((await worker.fetch(await signedRequest({ type: 'charge.refunded', data: { object: {} } }), env)).status, 200);
  assert.equal(env.sent.length, 0);
  assert.equal((await worker.fetch(new Request('https://x/'), env)).status, 404);
  env.EMAIL.send = async () => { throw new Error('E_RECIPIENT_NOT_ALLOWED'); };
  assert.equal((await worker.fetch(await signedRequest(ev), env)).status, 500);
});

// ---------- director portal (BR-037) ----------
import { FakeKV } from './helpers/fake-kv.mjs';
import { upsertDirector, listShowsFor } from '../functions/_lib/director/store.js';
import { fulfil, uploadEmail } from '../workers/order-alert/src/index.js';

test('worker with SHOWS: an order creates the show once (Stripe retries are safe) and the email names the code', async () => {
  const env = { ...fakeEnv(), SHOWS: new FakeKV() };
  const ev = { type: 'checkout.session.completed', data: { object: session() } };
  assert.equal((await worker.fetch(await signedRequest(ev), env)).status, 200);
  assert.equal((await worker.fetch(await signedRequest(ev), env)).status, 200);
  const shows = [...env.SHOWS.map.keys()].filter((k) => k.startsWith('show:'));
  assert.equal(shows.length, 1);
  const show = JSON.parse(env.SHOWS.map.get(shows[0]));
  assert.equal(show.name, 'The Grinch');
  assert.equal(show.partner, 'KidStage');
  assert.equal(show.offBook, 'Jan 10');
  assert.equal(show.status, 'awaiting_script');
  assert.equal(show.ownerEmail, 'director@example.com');
  assert.ok(env.sent[0].text.includes(`Show code: ${show.code.slice(0, 4)}-${show.code.slice(4)}`));
});

test('fulfil: client_reference_id ties the show to the signed-in director, even with another email', async () => {
  const kv = new FakeKV();
  const d = await upsertDirector(kv, { provider: 'apple', sub: 's', email: 'x@privaterelay.appleid.com', emailVerified: true });
  await fulfil(kv, session({ client_reference_id: `d_${d.id}` }));
  assert.equal((await listShowsFor(kv, d)).length, 1);
  const stranger = await fulfil(kv, session({ id: 'cs_live_other', client_reference_id: 'd_0000000000000000' }));
  assert.equal(stranger.owner, null);
});

test('internal routes: need the key; upload note goes to developer@; sign-in mail off until SIGNIN_EMAIL exists', async () => {
  const env = { ...fakeEnv(), INTERNAL_KEY: 'k'.repeat(32) };
  const post = (path, body, key = env.INTERNAL_KEY) => worker.fetch(new Request(`https://mailer${path}`, { method: 'POST', headers: { 'X-Internal-Key': key }, body: JSON.stringify(body) }), env);
  assert.equal((await post('/internal/upload', {}, 'wrong')).status, 403);
  const up = { showId: 'abc', name: 'Annie\nJr', code: '7Q4MXN98', director: 'd@example.com', files: [{ name: 'a.pdf', kind: 'pdf', size: 2048 }] };
  assert.equal((await post('/internal/upload', up)).status, 200);
  assert.equal(env.sent[0].to, TO);
  assert.equal(env.sent[0].subject, 'Script upload to set up: Annie Jr (1 file)');
  assert.ok(uploadEmail(up).text.includes('- a.pdf (pdf, 2 KB)'));
  const link = 'https://break-a-leg.app/auth/email/verify?t=abc_DEF-123';
  assert.equal((await post('/internal/signin', { to: 'dana@example.com', link })).status, 503);
  const out = [];
  env.SIGNIN_EMAIL = { send: async (m) => { out.push(m); } };
  assert.equal((await post('/internal/signin', { to: 'dana@example.com', link: 'https://evil.example/x' })).status, 400);
  assert.equal((await post('/internal/signin', { to: 'dana@example.com', link })).status, 200);
  assert.equal(out[0].to, 'dana@example.com');
  assert.ok(out[0].text.includes(link));
});
