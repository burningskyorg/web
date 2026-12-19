# Burning Sky website

Static HTML and CSS for the Burning Sky camp at Black Rock City, with JavaScript on Contact only. `docs/` is the complete Pages hosting artifact; it has no build step. The separately deployed [contact Worker](worker/README.md) is not part of the Pages artifact.

## Preview and test

```sh
python3 tools/preview.py
```

Open <http://127.0.0.1:8757/>. The development server disables directory listings and returns a default 404; open `/404.html` directly to preview the GitHub Pages error document. Its absolute back link intentionally points at the production apex because a custom 404 may be served at any URL depth.

For private LAN review, run tests first and serve a clean copy of the verified `docs/` tree (use a Git export once committed). Pass `--directory` for that copy and bind to the specific trusted LAN interface with `--bind`; stop it after review. It is plain HTTP, not a public host. GitHub Pages' default URL is public, not a private staging site.

```sh
python3 -m unittest discover -s tests -v
npm ci
npx playwright install
npx playwright test
```

Playwright starts its own loopback server and exercises desktop and mobile layouts. It intercepts the Contact providers and never sends a live submission. Generated reports and screenshots stay out of Git. See [CONTRIBUTING.md](CONTRIBUTING.md) for review steps, [SECURITY.md](SECURITY.md) for private reports, and [RIGHTS.md](RIGHTS.md) for asset provenance and reuse terms.

## Maintain the site

- Update registration status and current location on `docs/index.html`; leave the separate registration app alone unless the registration team confirms it is ready. `CONTENT-MAP.md` lists the route and migration decisions.
- Visual defaults live in `docs/assets/site.css`. The homepage uses the original site banner, and the browser favicon uses the supplied Burning Sky emblem. Link previews use a 1200 × 630 crop of the banner (`assets/images/burning-sky-social.jpg`). The checked-in Open Graph URLs target the production site; for a Pages preview snapshot, point only `og:url` and `og:image` at `https://burningskyorg.github.io/web/` and keep the production canonical links and preview `noindex` tags.
- Keep existing route paths, relative in-site links, and local images. When editing common navigation, update each checked-in HTML page and re-run the tests.
- Keep the approved camp policies unchanged until the camp has reviewed them. The photographer confirmed ownership of the original banner and requested its reuse on the site; do not assume it is covered by any future repository-wide license.

## Contact form

- `https://burningskyorg.github.io` uses the staging Worker and staging Turnstile widget. `https://burningsky.org` uses the separate production Worker and widget. The public endpoints and widget keys live in `docs/assets/contact.js`; delivery addresses and widget secrets stay in Cloudflare. Other origins, including `www`, localhost, and the LAN preview, cannot load the widget or send. Playwright exercises both supported origins with local mocks.
- Only the Contact page permits Turnstile and the two exact Worker endpoints in its CSP. The browser's required fields are a usability check; the [Worker](worker/README.md) validates submissions and Turnstile before calling SendGrid.
- Follow the [production activation gates](worker/README.md#production-activation) before cutover. Do not promote staging recipients or its test BCC. A live browser submission requires separate approval and inbox confirmation; a mock or a SendGrid acceptance is not delivery evidence.

## Before publishing

- External links open in a separate tab with `noopener noreferrer`. Social links, donation processors, and the external interest form also use `nofollow`; editorial references do not. Contact loads Turnstile only on the two supported origins; the other pages do not load third-party resources before a click. The interest form is separate from Contact: confirm camp ownership, ask only for necessary data, and review its public sharing, disclosures, and retention before leaving it linked at launch.
- HTML pages use a restrictive meta Content Security Policy (CSP) and `no-referrer`. 404 has a hash for its one inline style block. A meta policy cannot set `frame-ancestors` or other response-header controls. After choosing hosting, verify live HTTPS enforcement and actual response headers.
- **Before opening the repository:** review the content decisions in `CONTENT-MAP.md`. Scan the full candidate tree and Git history for private data and credentials. With the repository owner's approval, require PR review and passing static/Playwright CI before `main` can deploy; use protected Pages deployment and secret push protection where available.
- **Before attaching the domain:** the DNS administrator verifies the domain at the GitHub organization, confirms CAA permits Pages certificates, and coordinates apex/`www` records and rollback. Keep `docs/CNAME` absent until that coordinated step: adding it to the Pages source can bind the domain. If present, it must contain only `burningsky.org`. Verify HTTPS enforcement, `www` redirecting to the apex with path and query intact, and the custom 404 at `/updates/`. GitHub Pages may redirect its default URL after the custom domain is attached; if that URL still serves the page, it must remain staging-only. Decommission WordPress after validation with an approved retention plan for old submissions and accounts. Do not change mail records or the separate registration app.
