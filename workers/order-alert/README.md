# Cast Pack order alert

Stripe calls this Worker for every completed Cast Pack checkout (`checkout.session.completed`), and it emails
developer@gearheartai.org with the show name, group, off-book date, director, amount and order number. Free orders
(director code) are included: Stripe itself sends nothing for those.

## One-time setup
1. Cloudflare > break-a-leg.app > Email > Email Routing: enable it, add `developer@gearheartai.org` as a destination
   address and click the link in the verification email.
2. From this folder: `npx wrangler deploy`. Note the `https://breakaleg-order-alert.<subdomain>.workers.dev` URL.
3. Stripe (live) > Developers > Webhooks > Add destination: that URL, event `checkout.session.completed`.
   Copy the signing secret (`whsec_...`).
4. From this folder: `npx wrangler secret put STRIPE_WEBHOOK_SECRET` and paste it.
5. Test: Stripe webhook page > Send test event, or place a DIRECTOR-FREE order.

Tests: `npm test` at the repo root (tests/order-alert.test.mjs).
