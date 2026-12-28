# breakaleg-site

Public website for **Break a Leg: Line Rehearsal**, the iPad app built in
[`mattgierhart/ipad-line-reader`](https://github.com/mattgierhart/ipad-line-reader).

Plain static HTML, no build step, plus a few Cloudflare Pages Functions for show codes (`functions/`). The same static files are served by two hosts; the Functions run only on Cloudflare:

| Host | URL | Notes |
| --- | --- | --- |
| Cloudflare Pages | https://break-a-leg.app/ | Primary home once the Cloudflare Pages project and custom domain are set up (in progress 2026-11-25). Production branch `main`, build command none, output directory `/`. Uses `_headers` and `_redirects`. |
| GitHub Pages | https://mattgierhart.github.io/breakaleg-site/ | Legacy. These URLs were submitted with 1.0, so they keep serving the same pages. `.nojekyll` makes GitHub serve files as-is. |

| Page | Path | Used by |
| --- | --- | --- |
| `index.html` + `assets/landing.css` | `/` | Landing page (App Store Connect Marketing URL). Mobile first; the stage curtains are pure CSS. |
| `index.html#directors` | `/#directors` | Cast Pack teaser for directors: $19 a show, any cast size (PRD BR-035). Its button goes to `/cast-pack/`. |
| `cast-pack/index.html` | `/cast-pack/` | Cast Pack order page. The Stripe Payment Link goes in the `CHECKOUT_URL` constant at the bottom of this file; while empty, the button opens an email. |
| `cast-pack/thanks/index.html` | `/cast-pack/thanks/` | Where Stripe sends the director after paying (set as the Payment Link's "After payment" page). `noindex`. |
| `functions/show/[[path]].js` | `/show/<CODE>` | Link page families land on without the app. Never looks the code up; `noindex`. Cloudflare only. |
| `functions/api/show/[code].js` | `/api/show/<CODE>` | Script service the app calls. Contract: `CONTRACT.md` in the project files (show-codes). Cloudflare only. |
| `functions/.well-known/apple-app-site-association.js` | `/.well-known/apple-app-site-association` | Universal links for `/show/*`, `application/json`. Cloudflare only. |
| `director/index.html` + `assets/director.{js,css}` | `/director/` | Director portal (BR-037): sign in, My shows, show page (code, link, downloads, end date), upload, invite. `noindex`. |
| `functions/auth/[[path]].js`, `functions/api/director/[[path]].js` | `/auth/*`, `/api/director/*` | Director sign-in (Google, Apple, email link) and the portal's JSON API. Logic in `functions/_lib/director/`. Cloudflare only. |
| `line-learning-app/index.html` | `/line-learning-app/` | Search page for "line learning app". Search pages are listed in `tools/seo/pages.json` and checked on every pull request by `tools/seo-check.mjs` (one search per page, a `data-app-only` section, sitemap entry). A new HTML page that is not a search page goes in the `ignore` list in `tools/seo/config.json`; otherwise the check fails. |
| `robots.txt`, `sitemap.xml` | `/robots.txt`, `/sitemap.xml` | Crawl rules and the URL list for search engines. Add each new public page to the sitemap. |
| `support/index.html` | `/support/` | App Store Connect Support URL (required) |
| `privacy/index.html` | `/privacy/` | App Store Connect Privacy Policy URL (required) |
| `404.html` | any missing path | Not-found page |

Rules:

- Keep `/support/` and `/privacy/` stable; they are live in the App Store listing.
- All links and asset paths are relative so the pages work under the GitHub Pages `/breakaleg-site/` subpath.
- The privacy text must match App Privacy ("Data Not Collected") and `App/Resources/PrivacyInfo.xcprivacy`.
  The app repo keeps copies in `appstore/privacy-policy.md` and `appstore/support.md`; change both together.
- App Store buttons link to `https://apps.apple.com/app/id6834977811`; the `apple-itunes-app` meta tag shows Safari's smart banner.
- Images in `assets/img/`: `01-` to `06-` and `dev-*.webp` are downsized App Store screenshots (1.0 UI); `icon-*`,
  `favicon-32.png` and `apple-touch-icon.png` come from icon D; `lighthouse-m/-d.webp` (stage hero),
  `lighthouse-loop-m/-d.mp4` (ambient loop, added by JS only without reduced motion or save-data),
  `rehearse-home*.webp` and `curtain-call*.webp` are Higgsfield illustrations in the same paper-cutout diorama
  style as the app's 1.1 art (DES-011 in the app repo). No people or faces in the art.
- When 1.1 ships, swap the `01-` to `06-` and `dev-*` screenshots for the 1.1 set (project files `appstore/1.1/`).

Contact address: developer@gearheartai.org.

## Status (2026-11-25)

- Merged: #1 README, #2 static rebuild (landing, privacy, support), #3 mobile-first redesign, #4 Lighthouse Cat hero art and live App Store buttons.
- App Store Connect still points at the GitHub Pages URLs. Switch Support, Marketing and Privacy URLs to
  break-a-leg.app with the 1.1 submission, after 1.0 is approved; keep the github.io pages serving identical content.

## Show codes and Cast Packs

Director buys a Cast Pack on `/cast-pack/` (Stripe Payment Link), emails the script, and we mint a show with
`tools/castpack.mjs`. Families open `https://break-a-leg.app/show/<CODE>`; the app fetches `/api/show/<CODE>`.
Storage is one KV namespace bound as `SHOWS` (keys `code:`, `show:`, `script:`, `count:`). Scripts are never committed.

### One-time Cloudflare setup (a human, in the dashboard)

1. Done 2026-12-04: KV namespace `breakaleg-shows` (id in `wrangler.toml`).
2. Done 2026-12-04: bound as `SHOWS` through `wrangler.toml` for production and preview.
3. Optional rate limit: Security > WAF > Rate limiting rules. Expression `(http.request.uri.path wildcard "/api/show/*")`, for example 30 requests per 10 seconds per IP, action Block. Cloudflare does the counting; our code stores no IP addresses and never returns 429 itself.
4. Stripe: create a Payment Link for the Cast Pack ($19.00 USD, one show). Set "After payment" to "Don't show confirmation page, redirect customers to your website": `https://break-a-leg.app/cast-pack/thanks/`. Paste the link into `CHECKOUT_URL` in `cast-pack/index.html`.
5. Create an API token with Account > Workers KV Storage > Edit, and note the account id and namespace id. Keep them in your shell only: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `SHOWS_KV_NAMESPACE_ID`.

`wrangler.toml` is the source of truth for the Pages project: it binds the KV namespace `breakaleg-shows` as `SHOWS`. Change bindings there, not in the dashboard.

### Running shows

```
node tools/castpack.mjs mint --name "The Lighthouse Cat" --partner "KidStage" --script show.breakaleg --ends 2027-03-31
node tools/castpack.mjs update --code 7Q4M-XN98 --script show-v2.breakaleg   # same code, version + 1
node tools/castpack.mjs info   --code 7Q4M-XN98                              # status and download count
node tools/castpack.mjs end    --code 7Q4M-XN98                              # code returns 410
node tools/castpack.mjs revoke --code 7Q4M-XN98                              # code returns 404
```

Add `--local .wrangler/state` to any command to use the local store that `npm run dev` serves (no credentials needed).

### Develop and test

```
npm install        # wrangler is a devDependency; nothing is bundled into the site
npm test           # unit tests, Node's built-in runner, no network
npm run dev        # wrangler pages dev on http://localhost:8788 with a local KV bound as SHOWS
npm run e2e        # starts the dev server, mints a show, curls every route, stops the server
npm run e2e -- --script path/to/real.breakaleg   # same, with a real script file
```

CI (`.github/workflows/test.yml`) runs `npm test` only, when `functions/`, `tools/`, `tests/` or package files change.

### What Cloudflare publishes

The Pages project has no build command and output directory `/`, so the whole repo root is the site. That would publish
`tools/`, `tests/`, `functions/`, `package.json` and so on as static files. `functions/_middleware.js` plus `_routes.json`
answer 404 for those paths (the Function only runs for those paths and for `/api`, `/show`, `/.well-known`). The cleaner fix is a
real output directory (move the site files into `public/` and set it in the Pages project settings); that needs a dashboard
change, so it is not done here. `README.md` is still served at `/README.md`, as before.

## Director portal (BR-037, EPIC-15)

Directors sign in at `/director/`, see their shows, upload a script and invite families. Storage stays in the `SHOWS`
KV namespace (keys in CONTRACT.md section 8: `director:`, `session:`, `owner:`, `owner-id:`, `upload:`, `queue:` ...).
Orders create the show: the order Worker (`workers/order-alert`) calls `createShow` on `checkout.session.completed`.
"New show, $19" adds `client_reference_id=d_<director id>` to the Payment Link so the show lands in that account.

Sign-in providers appear only when their secrets are set (Pages > Settings > Variables and Secrets, Production):

| Provider | Secrets | Console setup |
| --- | --- | --- |
| Google | `GOOGLE_CLIENT_ID` (in wrangler.toml [vars]), `GOOGLE_CLIENT_SECRET` (secret) | Google Cloud > APIs & Services > Credentials > OAuth client (Web). Redirect URI `https://break-a-leg.app/auth/google/callback`. Consent screen: External, scopes openid, email, profile; publish it. |
| Apple | `APPLE_CLIENT_ID` (Services ID), `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY` (.p8 text) | Apple Developer > Identifiers > Services ID with Sign in with Apple, domain `break-a-leg.app`, return URL `https://break-a-leg.app/auth/apple/callback`; Keys > a Sign in with Apple key. |
| Email link | `INTERNAL_KEY` (also on the Worker), `EMAIL_SIGNIN=on` | Needs Cloudflare Email Service (Workers Paid) and the `SIGNIN_EMAIL` binding on the Worker. Off by default. |

`INTERNAL_KEY` (a long random string, same value on Pages and on the Worker) also turns on the "files uploaded" note
to developer@. Without it uploads still land in the queue.

Daily set-up run for PDF/Word/photo uploads:

```
node tools/castpack.mjs queue                                   # what is waiting
node tools/castpack.mjs download --show <id> --out ~/somewhere  # never inside the repo
node tools/castpack.mjs publish  --show <id> --script built.breakaleg
node tools/castpack.mjs assign   --code 7Q4M-XN98 --email director@school.org   # older shows into My shows
```
