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
