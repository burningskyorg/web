# Burning Sky contact Worker

The staging and production Workers share the same contact handler but use separate deployment targets, Turnstile secrets, routing, and rate-limit namespaces. Deploying a Worker does not modify the GitHub Pages site, WordPress or DNS. The handler processes contact submissions in memory and sends one plain-text notification to the camp; it does not send an automatic reply to the visitor. SendGrid acceptance is not proof of inbox delivery.

## CI and deployment

The [Contact Worker workflow](../.github/workflows/contact-worker.yml) runs only for changes under `worker/` or to that workflow. Pull requests run mock tests for both targets and a staging Wrangler dry-run without Cloudflare credentials. A matching push to `main` repeats the checks and, if they pass, deploys only to the existing `burning-sky-contact` staging Worker. Production has no CI deploy job or credentials; a push to `main` never deploys or enables it.

[Website CI](../.github/workflows/ci.yml) runs for website changes on pushes to `main` and pull requests targeting `main`. You can also run it manually from the Actions tab. GitHub Pages branch publishing is configured separately.

The staging workflow uses the existing GitHub Actions environment `contact-worker-staging`, restricted to `main`. It reads `CLOUDFLARE_ACCOUNT_ID` as an environment variable and `CLOUDFLARE_API_TOKEN` as an environment secret. Use an account-owned [Cloudflare token with the Editor role](https://developers.cloudflare.com/workers/authorization/workers/) scoped to the existing `burning-sky-contact` Worker, not to all Workers. That role can also manage this Worker's secrets, but the workflow does not change them. Keep the runtime secrets below in Cloudflare; GitHub Actions does not need them or a SendGrid credential.

## Configure staging

1. Use the **Burning Sky Cloudflare account**, not a personal account. Check that the account has a `workers.dev` subdomain and that the namespace in `wrangler.toml` is not shared with another limiter. Set the account explicitly through the operator's private Wrangler environment. No custom domain is needed for the review.
2. Create a separate Managed Turnstile widget, without pre-clearance, for `burningskyorg.github.io`. Keep the Formspree widget as-is. The replacement page must render this widget with `data-action="contact"`; the Worker checks the action and exact hostname reported by Siteverify against the allowed browser origin. The widget site key is public; the widget secret is not.
3. In the existing SendGrid account, choose a verified camp sender and check the account's sending quota. Create a dedicated restricted API key with **Mail Send** permission only. Do not reuse or rotate WordPress's key. Keep all values below in the Worker's encrypted **Secrets**, never in source or regular Wrangler vars:

   | Secret | Value |
   | --- | --- |
   | `TURNSTILE_SECRET_KEY` | Secret for the new widget |
   | `SENDGRID_API_KEY` | Dedicated Mail Send API key |
   | `CONTACT_FROM` | Verified camp sender address |
   | `CONTACT_TO` | Required list of approved visible recipients; use the test inbox for review |
   | `CONTACT_CC` | Optional list of approved visible copy recipients; leave unset in review |
   | `CONTACT_BCC` | Optional list of approved blind-copy recipients; leave unset in review |

   Recipient values are comma-separated bare email addresses, with optional ASCII spaces around each address (for example, `primary@example.com, backup@example.com`). Do not use display names. Empty entries, trailing or separator-only lists, control characters, and duplicate addresses (case-insensitive within or across To, CC, and BCC) are rejected. To and CC recipients can see one another; BCC recipients are hidden from To and CC. Recipient destinations come only from these Worker secrets, never from request fields.

   The combined To+CC+BCC list is capped at 1,000 recipients, matching SendGrid's documented [Mail Send limit](https://www.twilio.com/docs/sendgrid/api-reference/mail-send#limitations). This is the provider maximum, not a guarantee that 1,000 addresses fit within Cloudflare's secret-size limits; practical lists may need to be smaller.

   `CONTACT_TO`, `CONTACT_FROM`, `TURNSTILE_SECRET_KEY`, and `SENDGRID_API_KEY` are required. If a required value is unset, empty, or spaces-only, the Worker returns the generic `503 unavailable` response before consuming the rate limit or calling Turnstile or SendGrid. Unset, empty, and spaces-only `CONTACT_CC` or `CONTACT_BCC` values are treated as absent and omitted from the SendGrid request. Other malformed recipient values fail closed with the same generic response. Configuration values and provider credentials are not included in client errors or logged.

   **Updating recipients on the existing Worker:** In the Burning Sky Cloudflare dashboard, go to **Workers & Pages → `burning-sky-contact` → Settings → Variables and Secrets**. Edit `CONTACT_TO`, `CONTACT_CC`, or `CONTACT_BCC` as **Secret** entries, not plain-text variables. The existing single `CONTACT_TO` continues to work without migration. Wait until the recipient-list code is deployed before adding `CONTACT_CC` or using more than one address in any field. Keep the existing routing until new recipients are approved; leave optional entries unset if no copies are needed.

4. For a manual recovery deployment, use the reviewed commit and the authenticated camp Wrangler environment. From the repository root:

   ```sh
   cd worker
   npm ci --ignore-scripts --no-audit --no-fund
   ./node_modules/.bin/wrangler deploy --config wrangler.toml
   ```

   A Worker without the required configuration fails closed. Set the secrets directly in Cloudflare or, from `worker/`, through `./node_modules/.bin/wrangler secret put <NAME> --config wrangler.toml` with an interactive prompt or approved private input. Do not pass values as command arguments or paste them into chat. Read back the Worker version, public URL, rate-limit binding and secret names without revealing values. Leave Worker application observability off; do not log request bodies, tokens or provider responses. SendGrid and the receiving mailbox have their own data retention.

## Browser contract

- Only `/contact` is served. The browser sends a cross-origin `POST` with `Content-Type: application/json` and no credentials. `OPTIONS` permits the JSON preflight from configured exact origins. Origin checks constrain browser access; Turnstile is the bot check. The IP limit (five requests per minute per Cloudflare location) is approximate, not a global quota.
- JSON fields: `name` (up to 100 characters), `email` (up to 254), `message` (up to 3,000), `faq_acknowledged` (exactly `yes`), and `cf-turnstile-response` (fresh token, up to 2,048 characters). The serialized request is capped at 48 KiB.
- `202 {"ok":true}` means SendGrid accepted the message. Errors carry `{"ok":false,"error":"…"}`. The page should keep the draft, display a local status, and reset the challenge after an attempted send. Do not automatically retry a send: a network failure can leave delivery uncertain. `429 rate_limited` asks the visitor to wait a minute; `403 verification_failed` needs a fresh challenge. `503 unavailable` includes upstream failures without exposing details.
- The subject, verified `From`, and configured recipient lists are fixed; only `Reply-To` uses the visitor email. SendGrid tracking and footer are disabled for this notification. A camp member replies as usual from the inbox.

## Staging verification

Run `npm --prefix worker test` after installing the locked Worker dependencies; the suite uses mock providers. On the deployed staging Worker, check the Pages origin's preflight, refusal of an unlisted origin, and rejection of a POST without a token. Any repeat browser submission on the Pages origin requires separate approval and the approved staging inbox. Verify actual receipt and visitor `Reply-To`; do not send real mail from automated tests.

## Production activation

Use `wrangler.production.toml` only for `burning-sky-contact-production` on the verified Burning Sky Cloudflare account (workers.dev subdomain `burningsky`). The intended public endpoint is `https://burning-sky-contact-production.burningsky.workers.dev/contact`. Configure the separate Managed Turnstile widget with `burningsky.org` as its only hostname entry and no pre-clearance. [Turnstile hostname entries also cover subdomains](https://developers.cloudflare.com/turnstile/additional-configuration/hostname-management/); the production Worker enforces the apex-only boundary by requiring the exact browser origin `https://burningsky.org` and Siteverify hostname `burningsky.org` with action `contact`. `www` is redirect-only.

1. **Build without deploying.** From `worker/` on the reviewed, exact CI-green commit, install the locked tooling as above and run `WRANGLER_SEND_METRICS=false ./node_modules/.bin/wrangler deploy --dry-run --config wrangler.production.toml`. This does not provision or change anything in Cloudflare.
2. **Provision only after Alice coordinates and approves the deploy.** Reconfirm the reviewed SHA, account, Worker name, subdomain, and that namespace `2026121901` is not shared with another limiter. It has the same 5-per-60-second policy as staging but a different namespace. With the authorized production account and credential selected, run `./node_modules/.bin/wrangler deploy --config wrangler.production.toml --message "GitHub $(git rev-parse HEAD)"` from `worker/`. Read back the active deployment/version and verify `workers.dev`, previews, and custom routes are off. Do not apply this config over staging. Later Wrangler deploys can turn the endpoint off again while preserving existing secrets. Pause delivery before redeploying and verify both the gate and the endpoint exposure afterward.
3. **Keep delivery off while preparing bindings.** Store the production widget secret, dedicated SendGrid Mail Send key, verified camp From, and privately approved To (and any approved optional CC/BCC) as encrypted secrets on the production Worker only. Do not copy staging secrets, recipients, or test BCC. Read back binding names and the active version without printing values; confirm the recipient routing privately before making delivery possible. Leave `CONTACT_DELIVERY_ENABLED` unset. An apex preflight can succeed when paused, but an allowed-origin POST returns `503 unavailable` before rate limiting, Turnstile, or SendGrid unless that secret is exactly the string `true`.
4. **Enable public access and delivery as separate approvals.** When Alice approves endpoint exposure, enable only the production `workers.dev` endpoint with previews still off. While delivery is paused, verify the expected preflight from the apex and rejection of staging and `www`; an apex JSON POST with body `{}` should return `503 unavailable`. After private routing approval and explicit delivery authorization, set `CONTACT_DELIVERY_ENABLED` to exactly `true` as an encrypted secret on the production Worker. Read back the active version, public URL, and the binding type (Secret, not plain text). The same tokenless JSON probe should now return `400 invalid_input`. Do not send a real smoke email without separate authorization; coordinate one browser submission from the apex and verify inbox receipt and `Reply-To` before retiring WordPress.
5. **Pause or roll back without touching staging.** Remove the production delivery-enable secret and verify that the active version refuses apex POSTs with `503`; disable the production `workers.dev` endpoint if withdrawing public access. Do not fall back to staging or restore a version that had delivery enabled without re-verifying the gate. The [Pages domain cutover](../README.md#before-publishing) is separate and must be coordinated by Alice.
