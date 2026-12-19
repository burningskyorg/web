import { test as base, expect } from '@playwright/test';

const entries = ['/skydiving/', '/fireflies/', '/camping/'];
const routes = ['/', ...entries, '/contact/', '/rules/', '/privacy/', '/cookie-policy/', '/privacy-tools/'];
const turnstileScript = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const previewOrigin = 'https://burningskyorg.github.io';
const productionOrigin = 'https://burningsky.org';
const previewContact = `${previewOrigin}/web/contact/`;
const previewEndpoint = 'https://burning-sky-contact.burningsky.workers.dev/contact';
const productionEndpoint = 'https://burning-sky-contact-production.burningsky.workers.dev/contact';
const unsupportedOrigins = [
  'https://www.burningsky.org',
  'https://burningsky.org.example.invalid',
  'https://burningskyorg.github.io.example.invalid',
  'https://localhost',
  'http://burningsky.org',
  'https://burningsky.org:8443',
  'https://burningskyorg.github.io:8443',
];
const turnstileFixture = `
  window.__turnstileFixture = {
    resetCalls: 0,
    resetWidgetIds: [],
    rendered: [],
    completeChallenge(token) {
      const response = document.querySelector('[name="cf-turnstile-response"]');
      if (response) response.value = token;
    },
  };
  window.turnstile = {
    render(widget, options) {
      window.__turnstileFixture.rendered.push(options);
      const frame = document.createElement('div');
      frame.className = 'turnstile-fixture';
      frame.setAttribute('aria-label', 'Turnstile test fixture');
      frame.style.cssText = 'width:300px;min-width:300px;height:65px;background:#eee';
      widget.append(frame);
      const token = document.createElement('input');
      token.type = 'hidden';
      token.name = 'cf-turnstile-response';
      token.value = 'fake-turnstile-token';
      widget.append(token);
      return 'fixture-widget-id';
    },
    reset(widgetId) {
      window.__turnstileFixture.resetCalls += 1;
      window.__turnstileFixture.resetWidgetIds.push(widgetId);
      for (const token of document.querySelectorAll('[name="cf-turnstile-response"]')) token.value = '';
    },
  };
`;
const workerCorsHeaders = {
  'access-control-allow-origin': previewOrigin,
  'access-control-allow-methods': 'POST',
  'access-control-allow-headers': 'content-type',
};

// Install the guard before the first navigation. Watch the whole context so a
// link opening a new tab can't escape the local-only, read-only test server.
const test = base.extend({
  page: async ({ page, context, baseURL }, use) => {
    const errors = [];
    await context.route('**/*', async route => {
      const request = route.request();
      if (request.url() === turnstileScript && request.method() === 'GET') {
        return route.fulfill({ contentType: 'application/javascript', body: turnstileFixture });
      }
      // Preserve the browser's HTTPS origin and Pages prefix, but serve only local files.
      const { origin, pathname } = new URL(request.url());
      if (request.method() === 'GET' && [previewOrigin, productionOrigin, ...unsupportedOrigins].includes(origin)) {
        const url = baseURL + (origin === previewOrigin ? pathname.replace(/^\/web\//, '/') : pathname);
        return route.fulfill({ response: await route.fetch({ url, maxRedirects: 0 }) });
      }
      if (origin === baseURL && request.method() === 'GET') {
        return route.continue();
      }
      errors.push(`Blocked ${request.method()} ${request.url()}`);
      return route.abort();
    });
    await context.routeWebSocket('**/*', socket => {
      errors.push(`Blocked WebSocket ${socket.url()}`);
      return socket.close();
    });
    context.on('weberror', error => errors.push(error.error().message));
    context.on('console', message => {
      if (message.type() === 'error' && !message.text().startsWith('Failed to load resource:')) {
        errors.push(message.text());
      }
    });
    context.on('requestfailed', request => {
      if (request.url() === turnstileScript && request.failure()?.errorText.startsWith('net::ERR_BLOCKED_BY_CLIENT')) return;
      if (![previewEndpoint, productionEndpoint].includes(request.url())) {
        errors.push(`${request.failure()?.errorText} ${request.url()}`);
      }
    });
    context.on('response', response => {
      if (response.status() >= 400 && ![previewEndpoint, productionEndpoint].includes(response.url())) {
        errors.push(`${response.status()} ${response.url()}`);
      }
    });
    await use(page);
    expect(errors, 'Unexpected network activity or browser errors').toEqual([]);
  },
});

async function open(page, path) {
  const response = await page.goto(path);
  expect(response.status(), path).toBe(200);
}

async function mockWorker(context, respond, endpoint = previewEndpoint) {
  const posts = [];
  const corsHeaders = {
    ...workerCorsHeaders,
    'access-control-allow-origin': endpoint === previewEndpoint ? previewOrigin : productionOrigin,
  };
  await context.route(endpoint, async route => {
    const request = route.request();
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: corsHeaders });
      return;
    }
    posts.push({ method: request.method(), headers: await request.allHeaders(), body: request.postData() });
    await respond(route, request, corsHeaders);
  });
  return posts;
}

async function fulfillWorkerJson(route, status, body, corsHeaders = workerCorsHeaders) {
  await route.fulfill({
    status,
    contentType: 'application/json',
    headers: corsHeaders,
    body: JSON.stringify(body),
  });
}

// Compare resolved URLs, not literal hrefs: links can be relative for Pages.
async function follow(page, links, path) {
  const index = await links.evaluateAll((anchors, path) => anchors.findIndex(anchor =>
    anchor.origin === location.origin && anchor.pathname === path), path);
  expect(index, `Missing link to ${path}`).toBeGreaterThanOrEqual(0);
  const link = links.nth(index);
  await expect(link).toHaveAccessibleName(/\S/);
  await link.click();
  await expect(page).toHaveURL(path);
  await page.waitForLoadState('load');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
}

test('all normal pages declare local Burning Sky favicons that decode at their advertised sizes', async ({ page }) => {
  for (const path of routes) {
    await open(page, path);
    const icons = await page.locator('link[rel="icon"]').evaluateAll(links => Promise.all(links.map(async link => {
      const url = new URL(link.href);
      if (url.origin !== location.origin) throw new Error('Expected a same-origin favicon');
      const image = new Image();
      image.src = url.href;
      await image.decode();
      return [url.pathname, link.type, link.sizes.value, image.naturalWidth, image.naturalHeight];
    })));
    expect(icons).toEqual([
      ['/assets/favicon-32.png', 'image/png', '32x32', 32, 32],
      ['/assets/favicon-64.png', 'image/png', '64x64', 64, 64],
    ]);
  }
});

test('the hero uses the original camp subtitle without added copy', async ({ page }) => {
  await open(page, '/');
  const hero = page.getByRole('region', { name: 'Burning Sky', exact: true });
  await expect(hero.locator('p')).toHaveText(['A Burning Man Camp of Skydivers']);
});

test('home displays the original skydiver banner from a local asset', async ({ page }) => {
  await open(page, '/');
  const banner = page.getByRole('region', { name: 'Burning Sky', exact: true })
    .getByRole('img', { name: /skydiver.*Black Rock City/i });
  await expect(banner).toBeVisible();
  expect(await banner.evaluate(async image => {
    await image.decode();
    const url = new URL(image.currentSrc);
    return url.origin === location.origin && url.pathname.endsWith('/burning-sky-banner.jpg');
  })).toBe(true);
});

test('the full-width banner places text on the right or below the photo', async ({ page, isMobile }) => {
  await open(page, '/');
  const hero = page.getByRole('region', { name: 'Burning Sky', exact: true });
  const banner = hero.getByRole('img', { name: /skydiver.*Black Rock City/i });
  const photo = await banner.boundingBox();
  const title = await hero.getByRole('heading', { level: 1 }).boundingBox();
  const viewport = page.viewportSize();
  expect(photo.x).toBeCloseTo(0);
  expect(photo.width).toBeCloseTo(viewport.width);
  if (isMobile) {
    expect(title.y).toBeGreaterThanOrEqual(photo.y + photo.height);
  } else {
    expect(title.x).toBeGreaterThanOrEqual(photo.width / 2);
    expect(title.y).toBeGreaterThanOrEqual(photo.y);
    expect(title.y + title.height).toBeLessThanOrEqual(photo.y + photo.height);
  }
});

test('homepage navigation illustrations decode from local SVG files', async ({ page }) => {
  await open(page, '/');
  const icons = await page.locator('.card img').evaluateAll(images => Promise.all(images.map(async image => {
    await image.decode();
    const url = new URL(image.currentSrc);
    if (url.origin !== location.origin || !image.naturalWidth) throw new Error('Expected a loaded local illustration');
    return url.pathname;
  })));
  expect(icons).toEqual(['/assets/images/parachute.svg', '/assets/images/plane.svg', '/assets/images/tent.svg']);
});

test('home announces registration status and offers three entry links', async ({ page }) => {
  for (const path of entries) {
    await open(page, '/');
    await expect(page.getByText('Registration is not yet open for 2027')).toBeVisible();
    await follow(page, page.getByRole('main').getByRole('link'), path);
  }
});

test('home navigation opens the primary sections and contact', async ({ page }) => {
  for (const path of [...entries, '/contact/']) {
    await open(page, '/');
    await follow(page, page.getByRole('navigation', { name: 'Main', exact: true }).getByRole('link'), path);
  }
});

test('home footer links open rules and privacy', async ({ page }) => {
  for (const path of ['/rules/', '/privacy/']) {
    await open(page, '/');
    await follow(page, page.getByRole('contentinfo').getByRole('link'), path);
  }
});

test('privacy explains browsing and external services and links to Contact Us', async ({ page, context }) => {
  await open(page, '/privacy/');
  const main = page.getByRole('main');
  for (const name of ['Browsing this site', 'Links to other services', 'Contact form and security checks', 'Privacy questions and requests']) {
    await expect(main.getByRole('heading', { name, exact: true })).toBeVisible();
  }
  await expect(main.getByRole('link', { name: 'Twilio Privacy Notice', exact: true }))
    .toHaveAttribute('href', 'https://www.twilio.com/en-us/legal/privacy');
  await expect(main.getByRole('link', { name: 'Cloudflare Privacy Policy', exact: true })).toBeVisible();
  await expect(main).toContainText(/camp-operated Cloudflare Worker processes your name, email address, FAQ acknowledgment, and message/);
  await expect(main).toContainText(/uses SendGrid to send a notification to Burning Sky/);
  await expect(main).toContainText(/Cloudflare Turnstile checks browser information to help prevent abuse/);
  await expect(main).not.toContainText(/Formspree/);
  await expect(main).not.toContainText(/disabled in this preview|once it[’']s available/i);
  expect(await context.cookies()).toEqual([]);
  await follow(page, main.getByRole('link', { name: 'Contact Us', exact: true }), '/contact/');
});

for (const path of ['/cookie-policy/', '/privacy-tools/']) {
  test(`${path} points visitors to the current privacy policy`, async ({ page }) => {
    await open(page, path);
    await follow(page, page.getByRole('main').getByRole('link', { name: 'Privacy Policy' }), '/privacy/');
  });
}

test('an outbound link announces a new tab and sends no opener or referrer', async ({ page, context, baseURL }) => {
  // Fulfill only this exact destination in-browser; never send a real request.
  const destination = 'https://fb.me/BurningSkyCamp';
  let requestHeaders;
  await context.route(destination, async route => {
    requestHeaders = await route.request().allHeaders();
    await route.fulfill({ contentType: 'text/html', body: '<title>Outbound test fixture</title>' });
  });
  await open(page, '/');
  const link = page.getByRole('link', { name: 'Facebook group', exact: true });
  await expect(link).toHaveAccessibleDescription('Opens in a new tab.');
  const [tab] = await Promise.all([context.waitForEvent('page'), link.click()]);
  await expect(tab).toHaveTitle('Outbound test fixture');
  expect(await tab.evaluate(() => ({ opener: window.opener === null, referrer: document.referrer })))
    .toEqual({ opener: true, referrer: '' });
  expect(requestHeaders).not.toHaveProperty('referer');
  await expect(page).toHaveURL(baseURL + '/');
});

test('the custom 404 template loads its hashed stylesheet', async ({ page }) => {
  await open(page, '/404.html');
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(251, 246, 237)');
});

test('desktop gives regular paragraphs more room without widening FAQ answers', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Desktop text measure');
  await open(page, '/');
  const paragraph = page.getByText('Burning Sky is a theme camp that skydives.', { exact: false });
  const answer = page.getByText('Burning Sky is basically just a bunch of skydivers', { exact: false });
  const paragraphBox = await paragraph.boundingBox();
  const answerBox = await answer.boundingBox();
  expect(paragraphBox.width).toBeGreaterThan(answerBox.width + 100);
  expect(paragraphBox.x).toBeLessThan(answerBox.x);
});

test('the home FAQ starts open and a visitor can close and reopen an answer', async ({ page }) => {
  await open(page, '/');
  const question = page.getByText('Can I do a tandem skydive with Burning Sky?', { exact: true });
  const answer = page.getByRole('link', { name: 'a ride in the plane', exact: true });
  await expect(answer).toBeVisible();
  await question.click();
  await expect(answer).toBeHidden();
  await question.click();
  await expect(answer).toBeVisible();
});

for (const path of ['/', '/skydiving/', '/camping/']) {
  test(`${path} shows all FAQ answers by default`, async ({ page }) => {
    await open(page, path);
    const main = page.getByRole('main');
    expect(await main.locator('details').count()).toBeGreaterThan(0);
    await expect(main.locator('details:not([open])')).toHaveCount(0);
  });
}

test('slashless deep link resolves and its navigation still works', async ({ page }) => {
  await open(page, '/skydiving');
  await expect(page).toHaveURL('/skydiving/');
  await follow(page, page.getByRole('link'), '/');
});

test('first Tab reveals the skip link and Enter skips to main content', async ({ page }) => {
  await open(page, '/');
  await page.keyboard.press('Tab');
  const skip = page.getByRole('link', { name: /skip/i });
  await expect(skip).toBeFocused();
  await expect(skip).toBeVisible();
  await expect(skip).toBeInViewport();
  await page.keyboard.press('Enter');
  const main = page.getByRole('main');
  await expect(main).toBeFocused();
  await expect(main).toBeInViewport();
});

for (const path of routes) {
  test(`${path} loads without errors and fits the viewport`, async ({ page }) => {
    await open(page, path);
    const heading = page.getByRole('heading', { level: 1 });
    await expect(heading).toBeVisible();
    await expect(heading).toHaveAccessibleName(/\S/);
    const copy = page.getByRole('main').locator('p').first();
    await expect(copy).toBeVisible();
    // Scrolling triggers lazy loads, and decode also catches broken images served as 200.
    for (const image of await page.locator('img:visible').all()) {
      await image.scrollIntoViewIfNeeded();
      await image.evaluate(element => element.decode());
    }
    const layout = await copy.evaluate(async paragraph => {
      await document.fonts.ready;
      return {
        width: document.documentElement.scrollWidth,
        textSize: parseFloat(getComputedStyle(paragraph).fontSize),
      };
    });
    expect(layout.width).toBeLessThanOrEqual(page.viewportSize().width + 1);
    expect(layout.textSize).toBeGreaterThanOrEqual(14);
  });
}

test('Contact uses the heading to name the form without a second visible label', async ({ page }) => {
  await open(page, previewContact);
  await expect(page.getByText('Contact form', { exact: true })).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Send us a message' })).toBeVisible();
  const form = page.getByRole('form', { name: 'Send us a message' });
  await expect(form.getByRole('button', { name: 'Send message' })).toBeVisible();
});

test('Contact presents the provider disclosure as subtext below the form', async ({ page }) => {
  await open(page, previewContact);
  const form = page.locator('form');
  const disclosure = page.locator('#security-note');
  await expect(disclosure).toBeVisible();
  await expect(form).toHaveAccessibleDescription(/This form uses Cloudflare Turnstile.*Cloudflare Worker.*SendGrid/);
  const formBox = await form.boundingBox();
  const disclosureBox = await disclosure.boundingBox();
  expect(disclosureBox.y).toBeGreaterThanOrEqual(formBox.y + formBox.height);
  const fontSize = element => element.evaluate(node => parseFloat(getComputedStyle(node).fontSize));
  expect(await fontSize(disclosure)).toBeLessThan(await fontSize(form));
});

async function requestSubmitWithToken(page) {
  await page.getByLabel('Name').fill('Fixture Visitor');
  await page.getByLabel('Email').fill('visitor@example.invalid');
  await page.getByRole('checkbox', { name: /read the FAQ/i }).check();
  await page.getByLabel(/Comment or Message/).fill('Do not send this draft.');
  const prevented = await page.getByRole('form').evaluate(form => {
    const token = document.createElement('input');
    token.type = 'hidden';
    token.name = 'cf-turnstile-response';
    token.value = 'fixture-token';
    form.append(token);
    let prevented = false;
    form.addEventListener('submit', event => { prevented = event.defaultPrevented; }, { once: true });
    form.requestSubmit();
    return prevented;
  });
  expect(prevented).toBe(true);
  await expect(page.getByLabel(/Comment or Message/)).toHaveValue('Do not send this draft.');
}

test('Contact on unsupported origins never loads Turnstile or submits, even programmatically', async ({ page, baseURL }) => {
  const requests = [];
  page.on('request', request => {
    if (request.method() !== 'GET' || request.url() === turnstileScript) requests.push(request.url());
  });
  for (const origin of [baseURL, ...unsupportedOrigins]) {
    const url = `${origin}/contact/`;
    await open(page, url);
    expect(requests, origin).toEqual([]);
    await expect(page.getByRole('button', { name: 'Send message' })).toBeDisabled();
    const status = page.getByRole('status');
    await expect(status).toBeVisible();
    await expect(status).toHaveText('Sending messages is unavailable on this site. Please use the Contact Us page on burningsky.org.');
    await requestSubmitWithToken(page);
    await expect(page).toHaveURL(url);
    await expect(status).toContainText('Sending messages is unavailable');
    expect(requests, origin).toEqual([]);
  }
});

test('Contact on the production apex uses the production widget and Worker', async ({ page, context }) => {
  const posts = await mockWorker(context, (route, _request, headers) =>
    fulfillWorkerJson(route, 202, { ok: true }, headers), productionEndpoint);
  await open(page, `${productionOrigin}/contact/`);
  await expect(page.locator('.turnstile-fixture')).toBeVisible();
  expect(await page.evaluate(() => window.__turnstileFixture.rendered)).toEqual([
    { action: 'contact', sitekey: '0x4AAAAAAG4Fz1HDYcP_lC69', size: 'flexible' },
  ]);
  await page.getByLabel('Name').fill('Fixture Visitor');
  await page.getByLabel('Email').fill('visitor@example.invalid');
  await page.getByRole('checkbox', { name: /read the FAQ/i }).check();
  await page.getByLabel(/Comment or Message/).fill('Playwright fixture only; no real inquiry.');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('status')).toHaveText('Your message was sent. Thank you.');
  expect(posts).toHaveLength(1);
  expect(posts[0].method).toBe('POST');
  expect(posts[0].headers.origin).toBe(productionOrigin);
});

test('Contact sends JSON inline and clears the draft only after an accepted worker response', async ({ page, context }) => {
  const posts = await mockWorker(context, route => fulfillWorkerJson(route, 202, { ok: true }));
  await open(page, previewContact);
  await expect(page.locator('.turnstile-fixture')).toBeVisible();
  await expect(page.locator('.cf-turnstile')).toHaveAttribute('data-action', 'contact');
  await expect(page.locator('[name="cf-turnstile-response"]')).toHaveValue('fake-turnstile-token');
  await page.getByLabel('Name').fill('Fixture Visitor');
  await page.getByLabel('Email').fill('visitor@example.invalid');
  await page.getByRole('checkbox', { name: /read the FAQ/i }).check();
  await page.getByLabel(/Comment or Message/).fill('Playwright fixture only; no real inquiry.');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('status')).toHaveText('Your message was sent. Thank you.');
  await expect(page).toHaveURL(previewContact);
  expect(posts).toHaveLength(1);
  expect(posts[0].method).toBe('POST');
  expect(posts[0].headers['content-type']).toMatch(/application\/json/);
  expect(posts[0].headers.origin).toBe(previewOrigin);
  expect(posts[0].headers).not.toHaveProperty('cookie');
  expect(JSON.parse(posts[0].body)).toEqual({
    name: 'Fixture Visitor',
    email: 'visitor@example.invalid',
    faq_acknowledged: 'yes',
    message: 'Playwright fixture only; no real inquiry.',
    'cf-turnstile-response': 'fake-turnstile-token',
  });
  await expect(page.getByLabel('Name')).toHaveValue('');
  await expect(page.getByLabel('Email')).toHaveValue('');
  await expect(page.getByRole('checkbox', { name: /read the FAQ/i })).not.toBeChecked();
  await expect(page.getByLabel(/Comment or Message/)).toHaveValue('');
  await expect(page.locator('[name="cf-turnstile-response"]')).toHaveValue('');
  expect(await page.evaluate(() => window.__turnstileFixture.resetCalls)).toBe(1);
  expect(await page.evaluate(() => window.__turnstileFixture.resetWidgetIds)).toEqual(['fixture-widget-id']);
  expect(await page.evaluate(() => window.__turnstileFixture.rendered)).toEqual([
    { action: 'contact', sitekey: '0x4AAAAAAG3Ifu6IrqiWVPH5', size: 'flexible' },
  ]);
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
});

test('Contact native constraints prevent incomplete or invalid submissions', async ({ page, context }) => {
  const posts = await mockWorker(context, route => fulfillWorkerJson(route, 202, { ok: true }));
  await open(page, previewContact);
  const name = page.getByLabel('Name');
  const email = page.getByLabel('Email');
  const faq = page.getByRole('checkbox', { name: /read the FAQ/i });
  const message = page.getByLabel(/Comment or Message/);
  const form = page.locator('form');
  const send = page.getByRole('button', { name: 'Send message' });
  const scenarios = [
    async () => name.fill(''),
    async () => email.fill(''),
    async () => email.fill('not-an-email'),
    async () => faq.uncheck(),
    async () => message.fill(''),
  ];
  for (const invalidate of scenarios) {
    await name.fill('Fixture Visitor');
    await email.fill('visitor@example.invalid');
    await faq.check();
    await message.fill('Playwright fixture only; no real inquiry.');
    await invalidate();
    await send.click();
    expect(await form.evaluate(element => element.checkValidity())).toBe(false);
    expect(posts).toHaveLength(0);
  }
});

for (const [failure, body] of [
  ['script blocked', null],
  ['API missing', ''],
  ['render throws', 'window.turnstile = { render() { throw Error("Fixture error"); } };'],
  ['no widget ID', 'window.turnstile = { render() {} };'],
]) {
  test(`Contact keeps the draft and fails closed on Turnstile failure: ${failure}`, async ({ page, context }) => {
    await context.route(turnstileScript, route => body === null
      ? route.abort('blockedbyclient')
      : route.fulfill({ contentType: 'application/javascript', body }));
    await open(page, previewContact);
    const error = 'The security check could not be loaded. Reload the page and try again.';
    await expect(page.getByRole('status')).toHaveText(error);
    await expect(page.getByRole('button', { name: 'Send message' })).toBeDisabled();
    await requestSubmitWithToken(page);
    await expect(page).toHaveURL(previewContact);
    await expect(page.getByRole('status')).toHaveText(error);
  });
}

test('Contact does not reset or send when the widget has no response token', async ({ page, context }) => {
  const posts = await mockWorker(context, route => fulfillWorkerJson(route, 202, { ok: true }));
  await open(page, previewContact);
  await page.getByLabel('Name').fill('Fixture Visitor');
  await page.getByLabel('Email').fill('visitor@example.invalid');
  await page.getByRole('checkbox', { name: /read the FAQ/i }).check();
  const message = page.getByLabel(/Comment or Message/);
  await message.fill('Keep this draft until a challenge token exists.');
  await page.locator('[name="cf-turnstile-response"]').evaluate(token => { token.value = ''; });
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('status')).toContainText(/security check is not complete/i);
  await expect(message).toHaveValue('Keep this draft until a challenge token exists.');
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
  expect(await page.evaluate(() => window.__turnstileFixture.resetCalls)).toBe(0);
  expect(posts).toEqual([]);
});

for (const scenario of [
  { name: 'empty 202', status: 202, body: '' },
  { name: 'malformed 202', status: 202, body: '{not-json' },
  { name: 'contradictory 202 error code', status: 202, body: '{"ok":false,"error":"invalid_input"}' },
  { name: 'unexpected 200 payload', status: 200, body: '{"ok":true}' },
]) {
  test(`Contact treats ${scenario.name} as unconfirmed and warns about duplicates`, async ({ page, context }) => {
    const posts = await mockWorker(context, (route, _request, corsHeaders) => route.fulfill({
      status: scenario.status,
      contentType: 'application/json',
      headers: corsHeaders,
      body: scenario.body,
    }));
    await open(page, previewContact);
    await page.getByLabel('Name').fill('Fixture Visitor');
    await page.getByLabel('Email').fill('visitor@example.invalid');
    await page.getByRole('checkbox', { name: /read the FAQ/i }).check();
    const message = page.getByLabel(/Comment or Message/);
    await message.fill(`Draft retained after ${scenario.name}.`);
    await page.getByRole('button', { name: 'Send message' }).click();
    const status = page.getByRole('status');
    await expect(status).toContainText(/couldn.t confirm/i);
    await expect(status).toContainText(/retrying could duplicate/i);
    await expect(status).not.toContainText(/please try again|could not be accepted/i);
    await expect(page.getByLabel('Name')).toHaveValue('Fixture Visitor');
    await expect(page.getByLabel('Email')).toHaveValue('visitor@example.invalid');
    await expect(page.getByRole('checkbox', { name: /read the FAQ/i })).toBeChecked();
    await expect(message).toHaveValue(`Draft retained after ${scenario.name}.`);
    await expect(page.locator('[name="cf-turnstile-response"]')).toHaveValue('');
    await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
    expect(posts).toHaveLength(1);
  });
}

for (const scenario of [
  { name: 'invalid input', status: 400, error: 'invalid_input', message: /check your name/i },
  { name: 'expired challenge', status: 403, error: 'verification_failed', message: /security check could not be verified/i },
  { name: 'forbidden origin', status: 403, error: 'forbidden_origin', message: /request was not accepted/i },
  { name: 'rate limiting', status: 429, error: 'rate_limited', message: /wait before trying again/i },
  { name: 'service unavailable', status: 503, error: 'unavailable', message: /temporarily unavailable/i },
  { name: '202 without an ok response', status: 202, error: 'unavailable', message: /couldn.t confirm/i },
  { name: 'ok response without 202', status: 200, error: 'unavailable', ok: true, message: /couldn.t confirm/i },
]) {
  test(`Contact preserves the draft and releases the form after ${scenario.name}`, async ({ page, context }) => {
    const posts = await mockWorker(context, route => fulfillWorkerJson(route, scenario.status, {
      ok: scenario.ok ?? false,
      error: scenario.error,
    }));
    await open(page, previewContact);
    await page.getByLabel('Name').fill('Fixture Visitor');
    await page.getByLabel('Email').fill('visitor@example.invalid');
    await page.getByRole('checkbox', { name: /read the FAQ/i }).check();
    const message = page.getByLabel(/Comment or Message/);
    await message.fill(`Draft retained after ${scenario.error}.`);
    await page.getByRole('button', { name: 'Send message' }).click();
    const status = page.getByRole('status');
    await expect(status).toContainText(scenario.message);
    if (scenario.error === 'unavailable') {
      await expect(status).toContainText(/couldn.t confirm/i);
      await expect(status).toContainText(/retrying could duplicate/i);
    }
    await expect(page).toHaveURL(previewContact);
    await expect(page.getByLabel('Name')).toHaveValue('Fixture Visitor');
    await expect(page.getByLabel('Email')).toHaveValue('visitor@example.invalid');
    await expect(page.getByRole('checkbox', { name: /read the FAQ/i })).toBeChecked();
    await expect(message).toHaveValue(`Draft retained after ${scenario.error}.`);
    await expect(page.locator('[name="cf-turnstile-response"]')).toHaveValue('');
    await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
    expect(await page.evaluate(() => window.__turnstileFixture.resetCalls)).toBe(1);
    expect(posts).toHaveLength(1);
  });
}

test('Contact retries an uncertain response with the retained draft and a fresh challenge', async ({ page, context }) => {
  const posts = await mockWorker(context, route => {
    const response = posts.length === 1
      ? { status: 503, body: { ok: false, error: 'unavailable' } }
      : { status: 202, body: { ok: true } };
    return fulfillWorkerJson(route, response.status, response.body);
  });
  await open(page, previewContact);
  const name = page.getByLabel('Name');
  const email = page.getByLabel('Email');
  const faq = page.getByRole('checkbox', { name: /read the FAQ/i });
  const message = page.getByLabel(/Comment or Message/);
  const send = page.getByRole('button', { name: 'Send message' });
  await name.fill('Fixture Visitor');
  await email.fill('visitor@example.invalid');
  await faq.check();
  await message.fill('Retain this draft while retrying.');

  await send.click();
  const status = page.getByRole('status');
  await expect(status).toContainText(/couldn.t confirm/i);
  await expect(status).toContainText(/retrying could duplicate/i);
  await expect(name).toHaveValue('Fixture Visitor');
  await expect(email).toHaveValue('visitor@example.invalid');
  await expect(faq).toBeChecked();
  await expect(message).toHaveValue('Retain this draft while retrying.');
  await expect(page.locator('[name="cf-turnstile-response"]')).toHaveValue('');
  expect(JSON.parse(posts[0].body)).toEqual({
    name: 'Fixture Visitor',
    email: 'visitor@example.invalid',
    faq_acknowledged: 'yes',
    message: 'Retain this draft while retrying.',
    'cf-turnstile-response': 'fake-turnstile-token',
  });
  expect(await page.evaluate(() => window.__turnstileFixture.resetCalls)).toBe(1);

  await page.evaluate(() => window.__turnstileFixture.completeChallenge('fresh-turnstile-token'));
  await expect(page.locator('[name="cf-turnstile-response"]')).toHaveValue('fresh-turnstile-token');
  await send.click();
  await expect(status).toHaveText('Your message was sent. Thank you.');
  expect(posts).toHaveLength(2);
  expect(posts[1].method).toBe('POST');
  expect(JSON.parse(posts[1].body)).toEqual({
    name: 'Fixture Visitor',
    email: 'visitor@example.invalid',
    faq_acknowledged: 'yes',
    message: 'Retain this draft while retrying.',
    'cf-turnstile-response': 'fresh-turnstile-token',
  });
  await expect(name).toHaveValue('');
  await expect(email).toHaveValue('');
  await expect(faq).not.toBeChecked();
  await expect(message).toHaveValue('');
  await expect(page.locator('[name="cf-turnstile-response"]')).toHaveValue('');
  expect(await page.evaluate(() => window.__turnstileFixture.resetCalls)).toBe(2);
});

test('Contact preserves the draft after a network failure and resets the attempted challenge', async ({ page, context }) => {
  const posts = await mockWorker(context, route => route.abort('failed'));
  await open(page, previewContact);
  await page.getByLabel('Name').fill('Fixture Visitor');
  await page.getByLabel('Email').fill('visitor@example.invalid');
  await page.getByRole('checkbox', { name: /read the FAQ/i }).check();
  const message = page.getByLabel(/Comment or Message/);
  await message.fill('Keep this draft after a network error.');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('status')).toContainText(/could not connect|network/i);
  await expect(page.getByRole('status')).toContainText(/couldn.t confirm/i);
  await expect(message).toHaveValue('Keep this draft after a network error.');
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
  await expect(page.locator('[name="cf-turnstile-response"]')).toHaveValue('');
  expect(await page.evaluate(() => window.__turnstileFixture.resetCalls)).toBe(1);
  expect(posts).toHaveLength(1);
});

test('Contact rejects worker redirects and keeps the message on this page', async ({ page, context }) => {
  let followed = 0;
  await context.route('https://redirect-target.invalid/next', async route => {
    followed += 1;
    await route.fulfill({ status: 200, body: 'Unexpected redirect follow' });
  });
  const posts = await mockWorker(context, (route, _request, corsHeaders) => route.fulfill({
    status: 302,
    headers: { ...corsHeaders, location: 'https://redirect-target.invalid/next' },
    body: '',
  }));
  await open(page, previewContact);
  await page.getByLabel('Name').fill('Fixture Visitor');
  await page.getByLabel('Email').fill('visitor@example.invalid');
  await page.getByRole('checkbox', { name: /read the FAQ/i }).check();
  const message = page.getByLabel(/Comment or Message/);
  await message.fill('Do not navigate after a worker redirect.');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('status')).toContainText(/could not connect/i);
  await expect(page).toHaveURL(previewContact);
  await expect(message).toHaveValue('Do not navigate after a worker redirect.');
  expect(posts).toHaveLength(1);
  expect(followed).toBe(0);
});

test('Contact times out after the configured 20 seconds without losing the draft', async ({ page, context }) => {
  await page.addInitScript(() => {
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = milliseconds => {
      window.__contactTimeoutMs = milliseconds;
      return nativeTimeout(25);
    };
  });
  const posts = await mockWorker(context, async (route, _request, corsHeaders) => {
    await new Promise(resolve => setTimeout(resolve, 100));
    await route.fulfill({ status: 202, contentType: 'application/json', headers: corsHeaders, body: '{"ok":true}' });
  });
  await open(page, previewContact);
  await page.getByLabel('Name').fill('Fixture Visitor');
  await page.getByLabel('Email').fill('visitor@example.invalid');
  await page.getByRole('checkbox', { name: /read the FAQ/i }).check();
  const message = page.getByLabel(/Comment or Message/);
  await message.fill('Keep this draft after the request times out.');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('status')).toContainText(/timed out/i);
  await expect(page.getByRole('status')).toContainText(/couldn.t confirm/i);
  await expect(message).toHaveValue('Keep this draft after the request times out.');
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
  expect(await page.evaluate(() => window.__contactTimeoutMs)).toBe(20000);
  expect(await page.evaluate(() => window.__turnstileFixture.resetCalls)).toBe(1);
  expect(posts).toHaveLength(1);
});

test('Contact prevents a second send and protects edits while a request is pending', async ({ page, context }) => {
  let release;
  const responsePending = new Promise(resolve => { release = resolve; });
  const posts = await mockWorker(context, async (route, _request, corsHeaders) => {
    await responsePending;
    await route.fulfill({ status: 503, contentType: 'application/json', headers: corsHeaders, body: '{"ok":false,"error":"unavailable"}' });
  });
  await open(page, previewContact);
  await page.getByLabel('Name').fill('Fixture Visitor');
  await page.getByLabel('Email').fill('visitor@example.invalid');
  await page.getByRole('checkbox', { name: /read the FAQ/i }).check();
  const message = page.getByLabel(/Comment or Message/);
  await message.fill('Do not lose this draft while sending.');
  const send = page.getByRole('button', { name: 'Send message' });
  await send.click();
  const status = page.getByRole('status');
  await expect(status).toContainText(/sending/i);
  expect(await status.evaluate(element => element.closest('[aria-busy="true"]'))).toBeNull();
  expect(await page.locator('form').getAttribute('aria-busy')).toBeNull();
  await expect(send).toBeDisabled();
  await expect(page.getByLabel('Name')).toBeDisabled();
  await expect(page.getByLabel('Email')).toBeDisabled();
  await expect(page.getByRole('checkbox', { name: /read the FAQ/i })).toBeDisabled();
  await expect(message).toBeDisabled();
  await page.locator('form').evaluate(form => form.requestSubmit());
  expect(posts).toHaveLength(1);
  release();
  await expect(page.getByRole('status')).toContainText(/temporarily unavailable/i);
  await expect(send).toBeEnabled();
  await expect(page.getByLabel('Name')).toHaveValue('Fixture Visitor');
  await expect(page.getByLabel('Email')).toHaveValue('visitor@example.invalid');
  await expect(message).toHaveValue('Do not lose this draft while sending.');
  expect(posts).toHaveLength(1);
});

test('the Contact security widget fits a 320px viewport', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await open(page, previewContact);
  const widget = page.locator('.turnstile-fixture');
  await expect(widget).toBeVisible();
  const box = await widget.boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(320);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});

test('retired updates route returns 404', async ({ request }) => {
  const response = await request.get('/updates/', { maxRedirects: 0 });
  expect(response.status()).toBe(404);
});

test('the preview is not indexed and does not list asset directories', async ({ request }) => {
  const response = await request.get('/');
  expect(response.headers()['x-robots-tag']).toContain('noindex');
  expect((await request.get('/assets/images/', { maxRedirects: 0 })).status()).toBe(404);
});

test('navigation and prose reflow at a 320px viewport', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  for (const path of ['/', '/skydiving/', '/contact/']) {
    await open(page, path);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(321);
    await expect(page.getByRole('navigation', { name: 'Main', exact: true }).getByRole('link', { name: 'Contact Us' }))
      .toBeVisible();
  }
});
