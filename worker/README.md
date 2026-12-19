# Burning Sky contact Worker

This Worker stages a replacement for the public site's Formspree backend. Deploying it does not modify the GitHub Pages site, WordPress or DNS. It processes contact submissions in memory and sends one plain-text notification to the camp; it does not send an automatic reply to the visitor. SendGrid acceptance is not proof of inbox delivery.

## Configure and deploy

1. Use the **Burning Sky Cloudflare account**, not a personal account. Check that the account has a `workers.dev` subdomain and that the namespace in `wrangler.toml` is not shared with another limiter. Set the account explicitly through the operator's private Wrangler environment. No custom domain is needed for the review.
2. Create a separate Managed Turnstile widget, without pre-clearance, for `burningskyorg.github.io`. Keep the Formspree widget as-is. The replacement page must render this widget with `data-action="contact"`; the Worker checks the action and exact hostname reported by Siteverify against the allowed browser origin. The widget site key is public; the widget secret is not.
3. In the existing SendGrid account, choose a verified camp sender and check the account's sending quota. Create a dedicated restricted API key with **Mail Send** permission only. Do not reuse or rotate WordPress's key. Keep all values below in the Worker's encrypted **Secrets**, never in source or regular Wrangler vars:

   | Secret | Value |
   | --- | --- |
   | `TURNSTILE_SECRET_KEY` | Secret for the new widget |
   | `SENDGRID_API_KEY` | Dedicated Mail Send API key |
   | `CONTACT_FROM` | Verified camp sender address |
   | `CONTACT_TO` | Exactly one approved destination; use the test inbox for review |
   | `CONTACT_BCC` | Optional single approved blind-copy address; leave unset in review |

4. From the repository root, using the reviewed commit and the authenticated camp Wrangler environment:

   ```sh
   npm exec --yes --ignore-scripts --package=wrangler@4.176.0 -- wrangler deploy --config worker/wrangler.toml
   ```

   A Worker without the required configuration fails closed. Set the secrets directly in Cloudflare or through `wrangler secret put <NAME> --config worker/wrangler.toml` with an interactive prompt or approved private input. Do not pass values as command arguments or paste them into chat. Read back the Worker version, public URL, rate-limit binding and secret names without revealing values. Leave Worker application observability off; do not log request bodies, tokens or provider responses. SendGrid and the receiving mailbox have their own data retention.

## Browser contract

- Only `/contact` is served. The browser sends a cross-origin `POST` with `Content-Type: application/json` and no credentials. `OPTIONS` permits the JSON preflight from configured exact origins. Origin checks constrain browser access; Turnstile is the bot check. The IP limit (five requests per minute per Cloudflare location) is approximate, not a global quota.
- JSON fields: `name` (up to 100 characters), `email` (up to 254), `message` (up to 3,000), `faq_acknowledged` (exactly `yes`), and `cf-turnstile-response` (fresh token, up to 2,048 characters). The serialized request is capped at 48 KiB.
- `202 {"ok":true}` means SendGrid accepted the message. Errors carry `{"ok":false,"error":"…"}`. The page should keep the draft, display a local status, and reset the challenge after an attempted send. Do not automatically retry a send: a network failure can leave delivery uncertain. `429 rate_limited` asks the visitor to wait a minute; `403 verification_failed` needs a fresh challenge. `503 unavailable` includes upstream failures without exposing details.
- The subject, verified `From` and private recipients are fixed; only `Reply-To` uses the visitor email. SendGrid tracking and footer are disabled for this notification. A camp member replies as usual from the inbox.

## Verification and cutover

Run `node --test worker/test/*.test.mjs` locally; the suite uses mock providers. Use only synthetic data and the approved inbox for live verification. On the deployed review Worker, verify the known origin's preflight, refusal of an unlisted origin, and rejection of a POST without a token. Then submit **one** message through the replacement page on `https://burningskyorg.github.io` and verify receipt, visitor `Reply-To`, and a plain reply without tracking links or provider branding. Keep Formspree in use until those checks pass. Don't send real mail from automated tests.

The site switch is separate: install the public endpoint and new widget key on Contact, add the Worker origin to that page's `connect-src`, and update the privacy disclosure. Keep the Formspree settings intact so the site change can be reverted. Before enabling this Worker for production, set the approved final recipients and add the actual production origins in `wrangler.toml` and their corresponding hostnames in Turnstile. Verify once from the production page after domain cutover; no changes to mail/DNS are needed for this backend staging.
