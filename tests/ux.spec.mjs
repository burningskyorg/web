import { test as base, expect } from '@playwright/test';

const entries = ['/skydiving/', '/fireflies/', '/camping/'];
const routes = ['/', ...entries, '/contact/', '/rules/', '/privacy/', '/cookie-policy/', '/privacy-tools/'];
const turnstileScript = 'https://challenges.cloudflare.com/turnstile/v0/api.js';
const formspreeEndpoint = 'https://formspree.io/f/xbgyaqdv';
const turnstileFixture = `
  function renderFixtures() {
    for (const widget of document.querySelectorAll('.cf-turnstile')) {
      if (widget.querySelector('.turnstile-fixture')) continue;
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
    }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', renderFixtures, { once: true });
  } else {
    renderFixtures();
  }
`;

// Install the guard before the first navigation. Watch the whole context so a
// link opening a new tab can't escape the local-only, read-only test server.
const test = base.extend({
  page: async ({ page, context, baseURL }, use) => {
    const errors = [];
    await context.route('**/*', route => {
      const request = route.request();
      if (request.url() === turnstileScript && request.method() === 'GET') {
        return route.fulfill({ contentType: 'application/javascript', body: turnstileFixture });
      }
      if (new URL(request.url()).origin === baseURL && request.method() === 'GET') {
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
      if (message.type() === 'error') errors.push(message.text());
    });
    context.on('requestfailed', request => errors.push(`${request.failure()?.errorText} ${request.url()}`));
    context.on('response', response => {
      if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
    });
    await use(page);
    expect(errors, 'Unexpected network activity or browser errors').toEqual([]);
  },
});

async function open(page, path) {
  const response = await page.goto(path);
  expect(response.status(), path).toBe(200);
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
  await expect(main.getByRole('link', { name: 'Formspree Privacy Policy', exact: true })).toBeVisible();
  await expect(main.getByRole('link', { name: 'Cloudflare Privacy Policy', exact: true })).toBeVisible();
  await expect(main).toContainText('Your name, email address, FAQ acknowledgment, and message are sent to Formspree when you submit the contact form.');
  await expect(main).toContainText(/Cloudflare Turnstile processes browser information to help prevent abuse/);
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
  await open(page, '/contact/');
  await expect(page.getByText('Contact form', { exact: true })).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Send us a message' })).toBeVisible();
  const form = page.getByRole('form', { name: 'Send us a message' });
  await expect(form.getByRole('button', { name: 'Send message' })).toBeVisible();
});

test('Contact presents the provider disclosure as subtext below the form', async ({ page }) => {
  await open(page, '/contact/');
  const form = page.locator('form');
  const disclosure = page.locator('#security-note');
  await expect(disclosure).toBeVisible();
  await expect(form).toHaveAccessibleDescription(/This form uses Cloudflare Turnstile.*processed by Formspree/);
  const formBox = await form.boundingBox();
  const disclosureBox = await disclosure.boundingBox();
  expect(disclosureBox.y).toBeGreaterThanOrEqual(formBox.y + formBox.height);
  const fontSize = element => element.evaluate(node => parseFloat(getComputedStyle(node).fontSize));
  expect(await fontSize(disclosure)).toBeLessThan(await fontSize(form));
});

test('Contact submits the native form payload to the local Formspree fixture', async ({ page, context }) => {
  const posts = [];
  await context.route(formspreeEndpoint, async route => {
    const request = route.request();
    posts.push({ method: request.method(), body: request.postData() });
    await route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><title>Formspree fixture confirmation</title>',
    });
  });
  await open(page, '/contact/');
  await expect(page.locator('.turnstile-fixture')).toBeVisible();
  await expect(page.locator('[name="cf-turnstile-response"]')).toHaveValue('fake-turnstile-token');
  await page.getByLabel('Name').fill('Fixture Visitor');
  await page.getByLabel('Email').fill('visitor@example.invalid');
  await page.getByRole('checkbox', { name: /read the FAQ/i }).check();
  await page.getByLabel(/Comment or Message/).fill('Playwright fixture only; no real inquiry.');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page).toHaveTitle('Formspree fixture confirmation');
  expect(posts).toHaveLength(1);
  expect(posts[0].method).toBe('POST');
  expect(Object.fromEntries(new URLSearchParams(posts[0].body))).toEqual({
    name: 'Fixture Visitor',
    email: 'visitor@example.invalid',
    faq_acknowledged: 'yes',
    message: 'Playwright fixture only; no real inquiry.',
    'cf-turnstile-response': 'fake-turnstile-token',
  });
});

test('Contact native constraints prevent incomplete or invalid submissions', async ({ page, context }) => {
  const posts = [];
  await context.route(formspreeEndpoint, async route => {
    posts.push(route.request().method());
    await route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Unexpected fixture post</title>' });
  });
  await open(page, '/contact/');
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

test('Contact keeps the message on the page if the security check is unavailable', async ({ page, context }) => {
  const posts = [];
  await context.route(turnstileScript, route => route.fulfill({ contentType: 'application/javascript', body: '' }));
  await context.route(formspreeEndpoint, async route => {
    posts.push(route.request().method());
    await route.fulfill({ contentType: 'text/html', body: '<title>Unexpected fixture post</title>' });
  });
  await open(page, '/contact/');
  await page.getByLabel('Name').fill('Fixture Visitor');
  await page.getByLabel('Email').fill('visitor@example.invalid');
  await page.getByRole('checkbox', { name: /read the FAQ/i }).check();
  const message = page.getByLabel(/Comment or Message/);
  await message.fill('Do not send this without a security token.');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page).toHaveURL('/contact/');
  await expect(page.getByRole('status')).toContainText(/security check/i);
  await expect(message).toHaveValue('Do not send this without a security token.');
  expect(posts).toEqual([]);
});

test('the Contact security widget fits a 320px viewport', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await open(page, '/contact/');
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
