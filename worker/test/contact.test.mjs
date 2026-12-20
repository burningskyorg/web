import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import worker, { createWorker } from '../src/index.mjs';
import production from '../src/production.mjs';

const ORIGIN = 'https://burningskyorg.github.io';
const PRODUCTION_ORIGIN = 'https://burningsky.org';
const TOKEN = 'turnstile-token';
const VALIDATION_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const SENDGRID_URL = 'https://api.sendgrid.com/v3/mail/send';

function makeEnv(overrides = {}) {
  return {
    ALLOWED_ORIGINS: ORIGIN,
    TURNSTILE_SECRET_KEY: 'test-turnstile-secret',
    SENDGRID_API_KEY: 'test-sendgrid-key',
    CONTACT_FROM: 'contact@burningsky.example',
    CONTACT_TO: 'private@burningsky.example',
    CONTACT_RATE_LIMITER: { limit: async () => ({ success: true }) },
    ...overrides,
  };
}

function makeRequest({
  path = '/contact',
  method = 'POST',
  origin = ORIGIN,
  headers = {},
  body = {
    name: 'Ada Lovelace',
    email: 'ada@example.net',
    message: 'Please contact me.',
    faq_acknowledged: 'yes',
    'cf-turnstile-response': TOKEN,
  },
} = {}) {
  return new Request(`https://burningskyorg.github.io${path}`, {
    method,
    headers: {
      ...(origin === null ? {} : { Origin: origin }),
      ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      ...(method === 'POST' && body !== null ? { 'CF-Connecting-IP': '192.0.2.10' } : {}),
      ...headers,
    },
    ...(method !== 'POST' || body === null ? {} : { body: JSON.stringify(body) }),
  });
}

function successfulProviderFetch(calls = [], challenge = {}) {
  return async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url) === VALIDATION_URL) {
      return Response.json({
        success: true,
        action: 'contact',
        hostname: 'burningskyorg.github.io',
        ...challenge,
      });
    }
    if (String(url) === SENDGRID_URL) return new Response(null, { status: 202 });
    throw new Error(`Unexpected outbound URL: ${url}`);
  };
}

test('default Worker export exposes fetch without contacting providers on other paths', async () => {
  assert.equal(typeof worker.fetch, 'function');
  const response = await worker.fetch(new Request('https://burningskyorg.github.io/not-contact'), makeEnv());
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { ok: false, error: 'not_found' });
});

test('production permits apex preflight without any runtime settings', async () => {
  const response = await production.fetch(makeRequest({
    method: 'OPTIONS', origin: PRODUCTION_ORIGIN,
    headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' },
  }), {});
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-origin'), PRODUCTION_ORIGIN);
  assert.equal(response.headers.get('access-control-allow-methods'), 'POST');
  assert.equal(response.headers.get('access-control-allow-headers'), 'Content-Type');
});

test('production rejects non-apex origins even with an expanded runtime allowlist', async (t) => {
  const limit = t.mock.fn(async () => ({ success: false }));
  const providers = t.mock.method(globalThis, 'fetch', successfulProviderFetch());
  const env = makeEnv({
    ALLOWED_ORIGINS: `${ORIGIN},https://www.burningsky.org,${PRODUCTION_ORIGIN}`,
    CONTACT_DELIVERY_ENABLED: 'true',
    CONTACT_RATE_LIMITER: { limit },
  });
  for (const origin of [ORIGIN, 'https://www.burningsky.org', 'http://burningsky.org',
    `${PRODUCTION_ORIGIN}:443`, `${PRODUCTION_ORIGIN}/`, null]) {
    for (const method of ['OPTIONS', 'POST']) {
      const response = await production.fetch(makeRequest({ method, origin }), env);
      assert.equal(response.status, 403, `${method} ${origin}`);
      assert.deepEqual(await response.json(), { ok: false, error: 'forbidden_origin' });
      assert.equal(response.headers.get('access-control-allow-origin'), null);
    }
  }
  assert.equal(limit.mock.callCount(), 0);
  assert.equal(providers.mock.callCount(), 0);
});

test('production stays paused before quota or network unless delivery is explicitly enabled', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', successfulProviderFetch(calls, { hostname: 'burningsky.org' }));
  const limit = t.mock.fn(async () => ({ success: true }));
  for (const value of [undefined, 'false', '', 'TRUE', ' true', 'true ', 'true\n', '1', true]) {
    await t.test(`CONTACT_DELIVERY_ENABLED=${JSON.stringify(value)}`, async () => {
      const env = makeEnv({ CONTACT_RATE_LIMITER: { limit } });
      if (value !== undefined) env.CONTACT_DELIVERY_ENABLED = value;
      const response = await production.fetch(makeRequest({ origin: PRODUCTION_ORIGIN }), env);
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { ok: false, error: 'unavailable' });
      assert.equal(response.headers.get('access-control-allow-origin'), PRODUCTION_ORIGIN);
      assert.equal(limit.mock.callCount(), 0);
      assert.deepEqual(calls, []);
    });
  }
});

test('production accepts exact approval and an apex contact challenge without ALLOWED_ORIGINS', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', successfulProviderFetch(calls, { hostname: 'burningsky.org' }));
  const limit = t.mock.fn(async () => ({ success: true }));
  const env = makeEnv({ CONTACT_DELIVERY_ENABLED: 'true', CONTACT_RATE_LIMITER: { limit } });
  delete env.ALLOWED_ORIGINS;
  const response = await production.fetch(makeRequest({ origin: PRODUCTION_ORIGIN }), env);
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(response.headers.get('access-control-allow-origin'), PRODUCTION_ORIGIN);
  assert.equal(limit.mock.callCount(), 1);
  assert.deepEqual(calls.map(({ url }) => url), [VALIDATION_URL, SENDGRID_URL]);
});

test('production rejects mismatched Siteverify hostname or action before sending mail', async (t) => {
  for (const challenge of [
    { hostname: 'burningskyorg.github.io' },
    { hostname: 'www.burningsky.org' },
    { hostname: 'burningsky.org', action: 'other' },
  ]) {
    await t.test(JSON.stringify(challenge), async (t) => {
      const calls = [];
      t.mock.method(globalThis, 'fetch', successfulProviderFetch(calls, challenge));
      const response = await production.fetch(makeRequest({ origin: PRODUCTION_ORIGIN }),
        makeEnv({ CONTACT_DELIVERY_ENABLED: 'true' }));
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), { ok: false, error: 'verification_failed' });
      assert.deepEqual(calls.map(({ url }) => url), [VALIDATION_URL]);
    });
  }
});

test('staging does not read the production delivery secret', async (t) => {
  const env = makeEnv();
  Object.defineProperty(env, 'CONTACT_DELIVERY_ENABLED', {
    get() { assert.fail('staging must not read CONTACT_DELIVERY_ENABLED'); },
  });
  t.mock.method(globalThis, 'fetch', successfulProviderFetch());
  const response = await worker.fetch(makeRequest(), env);
  assert.equal(response.status, 202);
});

test('valid contact is verified and accepted by SendGrid', async () => {
  const calls = [];
  const worker = createWorker({ fetchImpl: successfulProviderFetch(calls) });
  const response = await worker.fetch(makeRequest(), makeEnv());

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(response.headers.get('access-control-allow-credentials'), null);
  assert.equal(response.headers.get('vary'), 'Origin');
  assert.deepEqual(calls.map(({ url }) => url), [VALIDATION_URL, SENDGRID_URL]);
});

test('multiple configured To recipients are sent in one personalization', async () => {
  const calls = [];
  const worker = createWorker({ fetchImpl: successfulProviderFetch(calls) });
  const response = await worker.fetch(makeRequest(), makeEnv({
    CONTACT_TO: ' first@burningsky.example , second@burningsky.example ',
  }));
  const mailCall = calls.find(({ url }) => url === SENDGRID_URL);

  assert.equal(response.status, 202);
  assert.deepEqual(JSON.parse(mailCall.init.body).personalizations, [{
    to: [
      { email: 'first@burningsky.example' },
      { email: 'second@burningsky.example' },
    ],
  }]);
});

test('configured BCC is added as one fixed SendGrid recipient', async () => {
  const calls = [];
  const worker = createWorker({ fetchImpl: successfulProviderFetch(calls) });
  const response = await worker.fetch(makeRequest(), makeEnv({ CONTACT_BCC: 'archive@burningsky.example' }));
  const mailCall = calls.find(({ url }) => url === SENDGRID_URL);

  assert.equal(response.status, 202);
  assert.deepEqual(JSON.parse(mailCall.init.body).personalizations[0], {
    to: [{ email: 'private@burningsky.example' }],
    bcc: [{ email: 'archive@burningsky.example' }],
  });
});

test('unset, empty, and spaces-only optional recipient secrets are omitted', async (t) => {
  for (const [label, overrides] of [
    ['unset', {}],
    ['empty', { CONTACT_CC: '', CONTACT_BCC: '' }],
    ['spaces only', { CONTACT_CC: '   ', CONTACT_BCC: '  ' }],
  ]) {
    await t.test(label, async () => {
      const calls = [];
      const response = await createWorker({ fetchImpl: successfulProviderFetch(calls) })
        .fetch(makeRequest(), makeEnv(overrides));
      const mailCall = calls.find(({ url }) => url === SENDGRID_URL);

      assert.equal(response.status, 202);
      assert.deepEqual(JSON.parse(mailCall.init.body).personalizations, [{
        to: [{ email: 'private@burningsky.example' }],
      }]);
    });
  }
});

test('multiple recipients route into To, CC, and BCC in one personalization', async () => {
  const calls = [];
  const worker = createWorker({ fetchImpl: successfulProviderFetch(calls) });
  const response = await worker.fetch(makeRequest({
    body: {
      name: 'Ada Lovelace', email: 'ada@example.net', message: 'Please contact me.',
      faq_acknowledged: 'yes', 'cf-turnstile-response': TOKEN,
      to: 'attacker@example.com', cc: 'attacker@example.com', bcc: 'attacker@example.com',
    },
  }), makeEnv({
    CONTACT_TO: ' to-a@burningsky.example , to-b@burningsky.example ',
    CONTACT_CC: ' cc-a@burningsky.example, cc-b@burningsky.example ',
    CONTACT_BCC: ' bcc-a@burningsky.example , bcc-b@burningsky.example ',
  }));
  const mailCall = calls.find(({ url }) => url === SENDGRID_URL);

  assert.equal(response.status, 202);
  assert.deepEqual(JSON.parse(mailCall.init.body).personalizations, [{
    to: [
      { email: 'to-a@burningsky.example' },
      { email: 'to-b@burningsky.example' },
    ],
    cc: [
      { email: 'cc-a@burningsky.example' },
      { email: 'cc-b@burningsky.example' },
    ],
    bcc: [
      { email: 'bcc-a@burningsky.example' },
      { email: 'bcc-b@burningsky.example' },
    ],
  }]);
});

function syntheticRecipientSecrets(counts) {
  let nextRecipient = 0;
  return Object.fromEntries(['CONTACT_TO', 'CONTACT_CC', 'CONTACT_BCC'].map((key, index) => {
    const addresses = Array.from({ length: counts[index] }, () => (
      `recipient-${nextRecipient++}@burningsky.example`
    ));
    return [key, addresses.join(',')];
  }));
}

test('1,001 configured recipients fail before limiter and provider calls', async () => {
  const calls = [];
  let limiterCalls = 0;
  const env = makeEnv({
    ...syntheticRecipientSecrets([333, 333, 335]),
    CONTACT_RATE_LIMITER: { limit: async () => { limiterCalls += 1; return { success: true }; } },
  });
  const response = await createWorker({ fetchImpl: successfulProviderFetch(calls) })
    .fetch(makeRequest(), env);

  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: 'unavailable' });
  assert.equal(limiterCalls, 0);
  assert.deepEqual(calls, []);
});

test('1,000 configured recipients are accepted and sent by the mock provider', async () => {
  const calls = [];
  const worker = createWorker({ fetchImpl: successfulProviderFetch(calls) });
  const response = await worker.fetch(makeRequest(), makeEnv({
    ...syntheticRecipientSecrets([333, 333, 334]),
  }));
  const mailCall = calls.find(({ url }) => url === SENDGRID_URL);
  const personalization = JSON.parse(mailCall.init.body).personalizations[0];
  const recipientCounts = ['to', 'cc', 'bcc'].map((role) => personalization[role].length);

  assert.equal(response.status, 202);
  assert.deepEqual(recipientCounts, [333, 333, 334]);
  assert.equal(recipientCounts.reduce((sum, count) => sum + count, 0), 1000);
  assert.equal(new Set(['to', 'cc', 'bcc'].flatMap((role) => (
    personalization[role].map(({ email }) => email)
  ))).size, 1000);
});

async function settledByNextTurn(pending) {
  const response = await Promise.race([pending, setImmediate()]);
  assert.ok(response instanceof Response, 'expected response by the next event loop turn');
  return response;
}

test('request deadline covers the entire body and cancels without waiting for cleanup', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const template = makeRequest();
  const bytes = new Uint8Array(await template.arrayBuffer());
  let stream;
  let canceled = false;
  const request = new Request(template.url, {
    method: 'POST', headers: template.headers, duplex: 'half',
    body: new ReadableStream({
      start(controller) { stream = controller; },
      cancel() { canceled = true; return new Promise(() => {}); },
    }),
  });
  const pending = createWorker({ fetchImpl: successfulProviderFetch(calls) }).fetch(request, makeEnv());
  t.mock.timers.tick(2999);
  // Even a valid JSON prefix is not a complete submission until the stream closes.
  stream.enqueue(bytes);
  await setImmediate();
  assert.equal(canceled, false);
  t.mock.timers.tick(1);
  const response = await settledByNextTurn(pending);
  assert.equal(canceled, true);
  assert.equal(request.body.locked, false);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { ok: false, error: 'invalid_input' });
  assert.equal(response.headers.get('access-control-allow-origin'), ORIGIN);
  assert.deepEqual(calls, []);
});

test('oversized UTF-8 body is rejected from the actual stream size', async () => {
  const calls = [];
  const value = {
    name: 'Ada',
    email: 'ada@example.net',
    message: 'A message',
    faq_acknowledged: 'yes',
    'cf-turnstile-response': TOKEN,
    extra: 'é'.repeat(24_600),
  };
  const serialized = JSON.stringify(value);
  assert.ok(serialized.length < 48 * 1024);
  const bytes = new TextEncoder().encode(serialized);
  assert.ok(bytes.byteLength > 48 * 1024);
  let canceled = false;
  const request = new Request('https://burningskyorg.github.io/contact', {
    method: 'POST',
    headers: {
      Origin: ORIGIN,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '192.0.2.10',
    },
    body: new ReadableStream({
      start(controller) { controller.enqueue(bytes); },
      cancel() { canceled = true; return new Promise(() => {}); },
    }),
    duplex: 'half',
  });
  assert.equal(request.headers.get('Content-Length'), null);
  const pending = createWorker({ fetchImpl: successfulProviderFetch(calls) }).fetch(request, makeEnv());
  const response = await settledByNextTurn(pending);

  assert.equal(canceled, true);
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { ok: false, error: 'payload_too_large' });
  assert.deepEqual(calls, []);
});

test('invalid address header syntax and overlong fields fail before provider calls', async (t) => {
  const invalidCases = [
    { email: 'ada@example.net\\r\\nBcc: other@example.net' },
    { email: `a${'x'.repeat(250)}@example.net` },
    { email: 'ada@example.net' + String.fromCharCode(13, 10) + 'Bcc: other@example.net' },
    { email: `${' '.repeat(255)}ada@example.net` },
    { name: '   ' },
    { message: '  ' },
    { faq_acknowledged: 'yes ' },
    { name: 'n'.repeat(101) },
    { message: 'm'.repeat(3001) },
    { 'cf-turnstile-response': 't'.repeat(2049) },
    { 'cf-turnstile-response': undefined },
  ];
  for (const change of invalidCases) {
    await t.test(JSON.stringify(Object.keys(change)), async () => {
      const calls = [];
      const body = {
        name: 'Ada', email: 'ada@example.net', message: 'A message',
        faq_acknowledged: 'yes', 'cf-turnstile-response': TOKEN, ...change,
      };
      const response = await createWorker({ fetchImpl: successfulProviderFetch(calls) })
        .fetch(makeRequest({ body }), makeEnv());
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { ok: false, error: 'invalid_input' });
      assert.deepEqual(calls, []);
    });
  }
});

test('route methods, media type, and preflight follow the narrow contact protocol', async (t) => {
  const worker = createWorker({ fetchImpl: successfulProviderFetch() });
  const env = makeEnv();
  const cases = [
    { label: 'unknown path', request: makeRequest({ path: '/contact/extra' }), status: 404, code: 'not_found' },
    { label: 'wrong method', request: makeRequest({ method: 'GET' }), status: 405, code: 'method_not_allowed' },
    { label: 'wrong media type', request: makeRequest({ headers: { 'Content-Type': 'text/plain' } }), status: 415, code: 'unsupported_media_type' },
    { label: 'missing Origin', request: makeRequest({ origin: null }), status: 403, code: 'forbidden_origin' },
    { label: 'unlisted Origin', request: makeRequest({ origin: 'https://other.example' }), status: 403, code: 'forbidden_origin' },
    { label: 'missing allowlist config', request: makeRequest(), env: makeEnv({ ALLOWED_ORIGINS: '' }), status: 503, code: 'unavailable' },
  ];
  for (const entry of cases) {
    await t.test(entry.label, async () => {
      const response = await worker.fetch(entry.request, entry.env ?? env);
      assert.equal(response.status, entry.status);
      assert.deepEqual(await response.json(), { ok: false, error: entry.code });
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('vary'), 'Origin');
      if (entry.label === 'unlisted Origin' || entry.label === 'missing Origin') {
        assert.equal(response.headers.get('access-control-allow-origin'), null);
      }
    });
  }

  const options = makeRequest({ method: 'OPTIONS' });
  options.headers.set('Access-Control-Request-Method', 'POST');
  options.headers.set('Access-Control-Request-Headers', 'content-type');
  const preflight = await worker.fetch(options, env);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'POST');
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'Content-Type');
  assert.equal(preflight.headers.get('access-control-allow-credentials'), null);
  assert.equal(preflight.headers.get('cache-control'), 'no-store');
  assert.equal(preflight.headers.get('vary'), 'Origin');

  const deniedPreflight = await worker.fetch(makeRequest({ method: 'OPTIONS', origin: 'https://other.example' }), env);
  assert.equal(deniedPreflight.status, 403);
  assert.equal(deniedPreflight.headers.get('access-control-allow-origin'), null);
  assert.deepEqual(await deniedPreflight.json(), { ok: false, error: 'forbidden_origin' });
});

test('allowlist parses comma-separated exact HTTPS origins with whitespace', async () => {
  const worker = createWorker({ fetchImpl: successfulProviderFetch() });
  const response = await worker.fetch(makeRequest(), makeEnv({ ALLOWED_ORIGINS: `${ORIGIN}, https://alt.example` }));
  assert.equal(response.status, 202);
  assert.equal(response.headers.get('access-control-allow-origin'), ORIGIN);
});

test('Siteverify hostname is bound to the validated Origin host', async () => {
  const altOrigin = 'https://alt.example';
  const fetchImpl = async (url) => {
    if (String(url) === VALIDATION_URL) {
      return Response.json({ success: true, action: 'contact', hostname: 'alt.example' });
    }
    return new Response(null, { status: 202 });
  };
  const response = await createWorker({ fetchImpl }).fetch(
    makeRequest({ origin: altOrigin }),
    makeEnv({ ALLOWED_ORIGINS: `${ORIGIN}, ${altOrigin}` }),
  );
  assert.equal(response.status, 202);
  assert.equal(response.headers.get('access-control-allow-origin'), altOrigin);
});

test('Siteverify failures fail closed without sending mail', async (t) => {
  const cases = [
    { label: 'invalid or duplicate token', status: 403, body: { success: false, 'error-codes': ['timeout-or-duplicate'] } },
    { label: 'rejected token', status: 403, body: { success: false, 'error-codes': ['invalid-input-response'] } },
    ...['internal-error', 'invalid-input-secret', 'missing-input-secret'].map((code) => ({
      label: code, status: 503, body: { success: false, 'error-codes': [code] },
    })),
    { label: 'service error takes priority', status: 503,
      body: { success: false, 'error-codes': ['invalid-input-response', 'internal-error'] } },
    { label: 'wrong hostname', status: 403, body: { success: true, action: 'contact', hostname: 'attacker.example' } },
    { label: 'wrong action', status: 403, body: { success: true, action: 'other', hostname: 'burningskyorg.github.io' } },
    { label: 'malformed success response', status: 503, body: { action: 'contact', hostname: 'burningskyorg.github.io' } },
    { label: 'success response missing action and hostname', status: 503, body: { success: true } },
  ];
  for (const scenario of cases) {
    await t.test(scenario.label, async () => {
      const calls = [];
      const fetchImpl = async (url, init) => {
        calls.push({ url: String(url), init });
        if (String(url) === VALIDATION_URL) return Response.json(scenario.body);
        return new Response(null, { status: 202 });
      };
      const response = await createWorker({ fetchImpl }).fetch(makeRequest(), makeEnv());
      assert.equal(response.status, scenario.status);
      assert.equal(response.headers.get('access-control-allow-origin'), ORIGIN);
      assert.deepEqual(await response.json(), {
        ok: false,
        error: scenario.status === 403 ? 'verification_failed' : 'unavailable',
      });
      assert.equal(calls.filter(({ url }) => url === SENDGRID_URL).length, 0);
      assert.equal(calls.length, 1);
    });
  }
});

test('provider calls use fixed URLs, deadlines, manual redirects, and minimal verification data', async () => {
  const calls = [];
  const worker = createWorker({ fetchImpl: successfulProviderFetch(calls) });
  const response = await worker.fetch(makeRequest(), makeEnv());
  assert.equal(response.status, 202);

  const verify = calls[0];
  assert.equal(verify.url, VALIDATION_URL);
  assert.equal(verify.init.method, 'POST');
  assert.equal(verify.init.redirect, 'manual');
  assert.ok(verify.init.signal instanceof AbortSignal);
  assert.deepEqual([...new URLSearchParams(verify.init.body).keys()].sort(), ['response', 'secret']);
  assert.equal(new URLSearchParams(verify.init.body).get('response'), TOKEN);
  assert.equal(new URLSearchParams(verify.init.body).get('secret'), 'test-turnstile-secret');

  const send = calls[1];
  assert.equal(send.url, SENDGRID_URL);
  assert.equal(send.init.method, 'POST');
  assert.equal(send.init.redirect, 'manual');
  assert.ok(send.init.signal instanceof AbortSignal);
  assert.equal(new Headers(send.init.headers).get('authorization'), 'Bearer test-sendgrid-key');
  const payload = JSON.parse(send.init.body);
  assert.deepEqual(payload.personalizations, [{ to: [{ email: 'private@burningsky.example' }] }]);
  assert.deepEqual(payload.from, { email: 'contact@burningsky.example', name: 'Burning Sky' });
  assert.deepEqual(payload.reply_to, { email: 'ada@example.net' });
  assert.equal(payload.subject, 'Burning Sky contact form message');
  assert.equal(payload.content[0].type, 'text/plain');
  assert.match(payload.content[0].value, /Burning Sky/);
  assert.match(payload.content[0].value, /Ada Lovelace/);
  assert.ok(payload.content[0].value.endsWith('Please contact me.'));
  assert.doesNotMatch(payload.content[0].value, /ada@example.net/);
  assert.deepEqual(payload.mail_settings, { footer: { enable: false } });
  assert.deepEqual(payload.tracking_settings, {
    click_tracking: { enable: false, enable_text: false },
    open_tracking: { enable: false },
    subscription_tracking: { enable: false },
    ganalytics: { enable: false },
  });
});

test('missing or blank required secrets fail before limiter and provider calls', async (t) => {
  for (const key of ['CONTACT_TO', 'CONTACT_FROM', 'TURNSTILE_SECRET_KEY', 'SENDGRID_API_KEY']) {
    for (const value of [undefined, '', '   ']) {
      await t.test(`${key}=${String(value)}`, async () => {
        const calls = [];
        let limiterCalls = 0;
        const env = makeEnv({ CONTACT_RATE_LIMITER: {
          limit: async () => { limiterCalls += 1; return { success: true }; },
        } });
        if (value === undefined) delete env[key];
        else env[key] = value;

        const response = await createWorker({ fetchImpl: successfulProviderFetch(calls) })
          .fetch(makeRequest(), env);

        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), { ok: false, error: 'unavailable' });
        assert.equal(limiterCalls, 0);
        assert.deepEqual(calls, []);
      });
    }
  }
});

test('malformed or duplicate recipient lists fail before limiter and provider calls', async (t) => {
  const cases = [
    ['empty element', { CONTACT_TO: 'first@burningsky.example,,second@burningsky.example' }],
    ['spaces-only element', { CONTACT_TO: 'first@burningsky.example,   ,second@burningsky.example' }],
    ['trailing separator', { CONTACT_TO: 'first@burningsky.example,' }],
    ['separator only', { CONTACT_CC: ' , ' }],
    ['display name', { CONTACT_CC: 'Camp <cc@burningsky.example>' }],
    ['control character', { CONTACT_BCC: `bcc@burningsky.example${String.fromCharCode(10)}other@burningsky.example` }],
    ['non-ASCII whitespace-only optional list', { CONTACT_CC: '\u00a0' }],
    ['non-ASCII whitespace before an address', { CONTACT_CC: ' \u00a0cc@burningsky.example' }],
    ['non-ASCII whitespace after an address', { CONTACT_BCC: 'bcc@burningsky.example\u00a0 ' }],
    ['control-only optional list', { CONTACT_BCC: '\n' }],
    ['duplicate within role', { CONTACT_TO: 'same@burningsky.example, SAME@burningsky.example' }],
    ['duplicate across roles', {
      CONTACT_TO: 'to@burningsky.example', CONTACT_CC: 'TO@burningsky.example',
    }],
    ['duplicate To and BCC', {
      CONTACT_TO: 'to@burningsky.example', CONTACT_BCC: 'To@burningsky.example',
    }],
  ];
  for (const [label, overrides] of cases) {
    await t.test(label, async () => {
      const calls = [];
      let limiterCalls = 0;
      const env = makeEnv({ ...overrides, CONTACT_RATE_LIMITER: {
        limit: async () => { limiterCalls += 1; return { success: true }; },
      } });
      const response = await createWorker({ fetchImpl: successfulProviderFetch(calls) })
        .fetch(makeRequest(), env);

      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { ok: false, error: 'unavailable' });
      assert.equal(limiterCalls, 0);
      assert.deepEqual(calls, []);
    });
  }
});

test('missing or unsafe configuration fails closed before outbound calls', async (t) => {
  const cases = [
    ['TURNSTILE_SECRET_KEY', undefined],
    ['SENDGRID_API_KEY', undefined],
    ['CONTACT_FROM', undefined],
    ['CONTACT_TO', undefined],
    ['CONTACT_RATE_LIMITER', undefined],
    ['CONTACT_TO', 'first@example.net,'],
    ['CONTACT_FROM', 'Camp <camp@example.net>'],
    ['CONTACT_BCC', ',archive@example.net'],
    ['CONTACT_BCC', 0],
    ['SENDGRID_API_KEY', ' key '],
    ['TURNSTILE_SECRET_KEY', ' secret '],
    ['ALLOWED_ORIGINS', 'http://burningskyorg.github.io'],
  ];
  for (const [key, value] of cases) {
    await t.test(`${key}=${String(value)}`, async () => {
      const calls = [];
      const env = makeEnv();
      if (value === undefined) delete env[key];
      else env[key] = value;
      const response = await createWorker({ fetchImpl: successfulProviderFetch(calls) }).fetch(makeRequest(), env);
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { ok: false, error: 'unavailable' });
      assert.deepEqual(calls, []);
    });
  }
});

test('rate limit uses only CF-Connecting-IP and fails closed', async (t) => {
  const observed = [];
  const calls = [];
  const env = makeEnv({ CONTACT_RATE_LIMITER: {
    limit: async (input) => { observed.push(input); return { success: true }; },
  } });
  const request = makeRequest({ headers: { 'X-Forwarded-For': '203.0.113.99' } });
  const response = await createWorker({ fetchImpl: successfulProviderFetch(calls) }).fetch(request, env);
  assert.equal(response.status, 202);
  assert.deepEqual(observed, [{ key: '192.0.2.10' }]);
  assert.equal(String(calls[0].init.body).includes('192.0.2.10'), false);
  assert.equal(String(calls[0].init.body).includes('203.0.113.99'), false);
  assert.equal(calls[1].init.body.includes('192.0.2.10'), false);
  assert.equal(calls[1].init.body.includes('203.0.113.99'), false);

  await t.test('missing Cloudflare IP ignores X-Forwarded-For', async () => {
    const providerCalls = [];
    const limiterCalls = [];
    const noIp = makeRequest({ headers: {
      'CF-Connecting-IP': '',
      'X-Forwarded-For': '203.0.113.99',
    } });
    const result = await createWorker({ fetchImpl: successfulProviderFetch(providerCalls) }).fetch(noIp, makeEnv({
      CONTACT_RATE_LIMITER: { limit: async (value) => { limiterCalls.push(value); return { success: true }; } },
    }));
    assert.equal(result.status, 503);
    assert.deepEqual(limiterCalls, []);
    assert.deepEqual(providerCalls, []);
  });

  for (const [label, limiter, expectedStatus, expectedError] of [
    ['limited', { limit: async () => ({ success: false }) }, 429, 'rate_limited'],
    ['binding failure', { limit: async () => { throw new Error('private failure'); } }, 503, 'unavailable'],
    ['malformed result', { limit: async () => ({}) }, 503, 'unavailable'],
  ]) {
    await t.test(label, async () => {
      const providerCalls = [];
      const result = await createWorker({ fetchImpl: successfulProviderFetch(providerCalls) })
        .fetch(makeRequest(), makeEnv({ CONTACT_RATE_LIMITER: limiter }));
      assert.equal(result.status, expectedStatus);
      assert.deepEqual(await result.json(), { ok: false, error: expectedError });
      if (expectedStatus === 429) assert.equal(result.headers.get('retry-after'), '60');
      assert.deepEqual(providerCalls, []);
    });
  }
});

for (const stage of ['Siteverify response', 'Siteverify body', 'SendGrid POST']) {
  test(`${stage} deadline aborts the operation and returns a sanitized 503 without retry`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls = [];
    let signal;
    let body;
    const fetchImpl = (url, init) => {
      if (stage === 'SendGrid POST' && url === VALIDATION_URL) {
        return successfulProviderFetch(calls)(url, init);
      }
      calls.push({ url, init });
      signal = init.signal;
      if (stage === 'Siteverify body') {
        body = new ReadableStream({
          start(controller) {
            signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
          },
        });
        return Promise.resolve(new Response(body));
      }
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    };
    const pending = createWorker({ fetchImpl }).fetch(makeRequest(), makeEnv());
    await setImmediate();
    if (stage === 'Siteverify body') assert.equal(body.locked, true);
    t.mock.timers.tick(6999);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    assert.equal(signal.aborted, true);
    const response = await settledByNextTurn(pending);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { ok: false, error: 'unavailable' });
    assert.equal(response.headers.get('access-control-allow-origin'), ORIGIN);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(calls.map(({ url }) => url),
      stage === 'SendGrid POST' ? [VALIDATION_URL, SENDGRID_URL] : [VALIDATION_URL]);
  });
}

test('provider outages and non-202 mail responses are sanitized and never retried', async (t) => {
  const cases = [
    { label: 'Siteverify network error', failAt: VALIDATION_URL, throwError: true, expectedCalls: 1 },
    { label: 'Siteverify redirect', failAt: VALIDATION_URL, status: 302, expectedCalls: 1 },
    { label: 'Siteverify malformed JSON', failAt: VALIDATION_URL, text: 'not-json', expectedCalls: 1 },
    { label: 'SendGrid 200 is not acceptance', failAt: SENDGRID_URL, status: 200, expectedCalls: 2 },
    { label: 'SendGrid redirect is not followed', failAt: SENDGRID_URL, status: 302, expectedCalls: 2 },
    { label: 'SendGrid server error', failAt: SENDGRID_URL, status: 500, expectedCalls: 2 },
    { label: 'SendGrid network error', failAt: SENDGRID_URL, throwError: true, expectedCalls: 2 },
  ];
  for (const scenario of cases) {
    await t.test(scenario.label, async () => {
      const calls = [];
      const fetchImpl = async (url, init) => {
        const normalized = String(url);
        calls.push({ url: normalized, init });
        if (normalized === scenario.failAt) {
          if (scenario.throwError) throw new Error('private upstream error');
          if (scenario.text !== undefined) return new Response(scenario.text, { status: 200 });
          return new Response('private provider response', {
            status: scenario.status,
            headers: scenario.status === 302 ? { Location: 'https://redirect.example/private' } : {},
          });
        }
        if (normalized === VALIDATION_URL) {
          return Response.json({ success: true, action: 'contact', hostname: 'burningskyorg.github.io' });
        }
        return new Response(null, { status: 202 });
      };
      const response = await createWorker({ fetchImpl }).fetch(makeRequest(), makeEnv());
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { ok: false, error: 'unavailable' });
      assert.equal(calls.length, scenario.expectedCalls);
      assert.ok(calls.every(({ init }) => init.redirect === 'manual'));
    });
  }
});

test('malformed UTF-8 and malformed JSON fail as invalid input', async (t) => {
  const bodies = [
    new Uint8Array([0xff, 0xfe]),
    new TextEncoder().encode('{"name":'),
  ];
  for (const [index, bytes] of bodies.entries()) {
    await t.test(`body ${index + 1}`, async () => {
      const calls = [];
      const request = new Request('https://burningskyorg.github.io/contact', {
        method: 'POST',
        headers: {
          Origin: ORIGIN,
          'Content-Type': 'application/json',
          'CF-Connecting-IP': '192.0.2.10',
        },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        duplex: 'half',
      });
      const response = await createWorker({ fetchImpl: successfulProviderFetch(calls) }).fetch(request, makeEnv());
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { ok: false, error: 'invalid_input' });
      assert.deepEqual(calls, []);
    });
  }
});

test('unused non-200 Siteverify response body is canceled without waiting for cleanup', async () => {
  let canceled = false;
  const fetchImpl = async (url) => {
    if (String(url) === VALIDATION_URL) {
      const body = new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('private provider body')); },
        cancel() { canceled = true; return new Promise(() => {}); },
      });
      return new Response(body, { status: 500 });
    }
    throw new Error('mail must not be sent');
  };
  const response = await settledByNextTurn(createWorker({ fetchImpl }).fetch(makeRequest(), makeEnv()));
  assert.equal(response.status, 503);
  assert.equal(canceled, true);
});

test('SendGrid acceptance does not wait for unused response cleanup', async () => {
  let canceled = false;
  const fetchImpl = (url, init) => {
    if (url === VALIDATION_URL) return successfulProviderFetch()(url, init);
    return new Response(new ReadableStream({
      cancel() { canceled = true; return new Promise(() => {}); },
    }), { status: 202 });
  };
  const response = await settledByNextTurn(createWorker({ fetchImpl }).fetch(makeRequest(), makeEnv()));
  assert.equal(response.status, 202);
  assert.equal(canceled, true);
});

test('failure to discard a successful SendGrid body does not change acceptance', async () => {
  const fetchImpl = async (url) => {
    if (String(url) === VALIDATION_URL) {
      return Response.json({ success: true, action: 'contact', hostname: 'burningskyorg.github.io' });
    }
    return new Response(new ReadableStream({
      cancel() { throw new Error('discard failed'); },
    }), { status: 202 });
  };
  const response = await createWorker({ fetchImpl }).fetch(makeRequest(), makeEnv());
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { ok: true });
});
