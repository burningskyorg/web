const TURNSTILE_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const SENDGRID_URL = 'https://api.sendgrid.com/v3/mail/send';
const MAX_BODY_BYTES = 48 * 1024;
const MAX_RECIPIENTS = 1000;
// Leave 3s of the page's 20s budget for transit, rate limiting and other work.
const BODY_TIMEOUT_MS = 3000;
const PROVIDER_TIMEOUT_MS = 7000;
const SITEVERIFY_SERVICE_ERRORS = new Set(['internal-error', 'invalid-input-secret', 'missing-input-secret']);

function response(status, payload, origin = null) {
  const headers = new Headers({ 'Cache-Control': 'no-store', Vary: 'Origin' });
  if (origin) headers.set('Access-Control-Allow-Origin', origin);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(payload), { status, headers });
}

function error(status, code, origin = null, extra = {}) {
  const result = response(status, { ok: false, error: code }, origin);
  for (const [key, value] of Object.entries(extra)) result.headers.set(key, value);
  return result;
}

function configuredOrigins(env) {
  if (typeof env?.ALLOWED_ORIGINS !== 'string') return null;
  const values = env.ALLOWED_ORIGINS.split(',').map((value) => value.trim());
  if (!values.length) return null;
  const result = new Set();
  for (const value of values) {
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.origin !== value) return null;
      result.add(value);
    } catch { return null; }
  }
  return result.size ? result : null;
}

const EMAIL_PATTERN = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

function hasControl(value) {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 32 || (code >= 127 && code <= 159)) return true;
  }
  return false;
}

function validMailbox(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 254) return false;
  if (hasControl(value)) return false;
  const at = value.lastIndexOf('@');
  return at > 0 && at <= 64 && EMAIL_PATTERN.test(value);
}

function trimAsciiSpaces(value) {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === ' ') start += 1;
  while (end > start && value[end - 1] === ' ') end -= 1;
  return value.slice(start, end);
}

function configuredRecipients(value, optional = false) {
  if (optional && (value === undefined || value === null
      || (typeof value === 'string' && /^ *$/.test(value)))) return [];
  if (typeof value !== 'string' || !value || hasControl(value)) return null;
  const addresses = value.split(',').map(trimAsciiSpaces);
  return addresses.every(validMailbox) ? addresses : null;
}

async function discard(stream) {
  try { await stream?.cancel(); } catch { /* best-effort cleanup only */ }
}

function providerDeadline() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

async function readRequestBody(request) {
  const length = request.headers.get('Content-Length');
  if (length !== null) {
    if (!length || ![...length].every((character) => character >= '0' && character <= '9')) return { error: 'invalid_input' };
    if (Number(length) > MAX_BODY_BYTES) return { error: 'payload_too_large' };
  }
  if (!request.body) return { error: 'invalid_input' };
  const reader = request.body.getReader();
  let timer;
  try {
    // One deadline for the whole stream, independent of progress or cancel completion.
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ error: 'invalid_input' }), BODY_TIMEOUT_MS);
    });
    const result = await Promise.race([readBodyBytes(reader), deadline]);
    if (result.error) void discard(reader);
    return result;
  } catch {
    return { error: 'invalid_input' };
  } finally {
    clearTimeout(timer);
    try { reader.releaseLock(); } catch { /* reader may already be released */ }
  }
}

async function readBodyBytes(reader) {
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!(value instanceof Uint8Array)) return { error: 'invalid_input' };
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) return { error: 'payload_too_large' };
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return { error: 'invalid_input' };
  }
}

function validateInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || typeof body.name !== 'string' || typeof body.email !== 'string' || typeof body.message !== 'string'
      || body.faq_acknowledged !== 'yes' || typeof body['cf-turnstile-response'] !== 'string') return null;
  const name = body.name.trim();
  const email = body.email;
  const message = body.message.trim();
  const token = body['cf-turnstile-response'];
  if (!name || name.length > 100 || !message || message.length > 3000) return null;
  if (!validMailbox(email) || hasControl(body.email)) return null;
  if (!token.trim() || token.length > 2048) return null;
  return { name, email, message, token: token.trim() };
}

async function handle(request, env, { fetchImpl = globalThis.fetch, allowedOrigins, canDeliver }) {
  const url = new URL(request.url);
  if (url.pathname !== '/contact') return error(404, 'not_found');
  const origins = allowedOrigins ?? configuredOrigins(env);
  const origin = request.headers.get('Origin');
  const allowedOrigin = origin && origins?.has(origin) ? origin : null;
  if (request.method === 'OPTIONS') {
    if (!origins) return error(503, 'unavailable');
    if (!allowedOrigin) return error(403, 'forbidden_origin');
    const headers = new Headers({
      'Cache-Control': 'no-store', Vary: 'Origin',
      'Access-Control-Allow-Origin': allowedOrigin,
      'Access-Control-Allow-Methods': 'POST',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== 'POST') return error(405, 'method_not_allowed', allowedOrigin);
  if (!origins) return error(503, 'unavailable');
  if (!allowedOrigin) return error(403, 'forbidden_origin');
  if (canDeliver && !canDeliver(env)) return error(503, 'unavailable', origin);

  const limiter = env.CONTACT_RATE_LIMITER;
  const required = ['TURNSTILE_SECRET_KEY', 'SENDGRID_API_KEY', 'CONTACT_FROM'];
  if (required.some((key) => typeof env[key] !== 'string'
      || !env[key].trim() || env[key].trim() !== env[key] || hasControl(env[key]))) {
    return error(503, 'unavailable', origin);
  }
  const to = configuredRecipients(env.CONTACT_TO);
  const cc = configuredRecipients(env.CONTACT_CC, true);
  const bcc = configuredRecipients(env.CONTACT_BCC, true);
  if (!validMailbox(env.CONTACT_FROM) || !to || !cc || !bcc) return error(503, 'unavailable', origin);
  const allRecipients = [...to, ...cc, ...bcc];
  if (allRecipients.length > MAX_RECIPIENTS) return error(503, 'unavailable', origin);
  if (new Set(allRecipients.map((email) => email.toLowerCase())).size !== allRecipients.length) {
    return error(503, 'unavailable', origin);
  }
  if (!limiter || typeof limiter.limit !== 'function') return error(503, 'unavailable', origin);
  if (request.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    return error(415, 'unsupported_media_type', origin);
  }

  const bodyResult = await readRequestBody(request);
  if (bodyResult.error === 'payload_too_large') return error(413, 'payload_too_large', origin);
  if (bodyResult.error) return error(400, 'invalid_input', origin);
  let body;
  try { body = JSON.parse(bodyResult.text); } catch { return error(400, 'invalid_input', origin); }
  const input = validateInput(body);
  if (!input) return error(400, 'invalid_input', origin);
  const ip = request.headers.get('CF-Connecting-IP');
  if (!ip) return error(503, 'unavailable', origin);
  let rate;
  try { rate = await limiter.limit({ key: ip }); } catch { return error(503, 'unavailable', origin); }
  if (!rate || typeof rate.success !== 'boolean') return error(503, 'unavailable', origin);
  if (!rate.success) return error(429, 'rate_limited', origin, { 'Retry-After': '60' });

  let challenge;
  const verifyDeadline = providerDeadline();
  try {
    const verifyResponse = await fetchImpl(TURNSTILE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret: env.TURNSTILE_SECRET_KEY, response: input.token }),
      redirect: 'manual',
      signal: verifyDeadline.signal,
    });
    if (verifyResponse.status !== 200) {
      void discard(verifyResponse.body);
      return error(503, 'unavailable', origin);
    }
    challenge = await verifyResponse.json();
  } catch {
    return error(503, 'unavailable', origin);
  } finally {
    verifyDeadline.clear();
  }
  if (!challenge || typeof challenge !== 'object' || Array.isArray(challenge) || typeof challenge.success !== 'boolean') {
    return error(503, 'unavailable', origin);
  }
  if (!challenge.success) {
    const codes = challenge['error-codes'];
    if (Array.isArray(codes) && codes.some((code) => SITEVERIFY_SERVICE_ERRORS.has(code))) {
      return error(503, 'unavailable', origin);
    }
    return error(403, 'verification_failed', origin);
  }
  if (typeof challenge.action !== 'string' || typeof challenge.hostname !== 'string') {
    return error(503, 'unavailable', origin);
  }
  let hostname;
  try { hostname = new URL(origin).hostname; } catch { return error(403, 'forbidden_origin'); }
  if (challenge.action !== 'contact' || challenge.hostname !== hostname) {
    return error(403, 'verification_failed', origin);
  }

  const personalization = { to: to.map((email) => ({ email })) };
  if (cc.length) personalization.cc = cc.map((email) => ({ email }));
  if (bcc.length) personalization.bcc = bcc.map((email) => ({ email }));
  const payload = {
    personalizations: [personalization],
    from: { email: env.CONTACT_FROM, name: 'Burning Sky' },
    reply_to: { email: input.email },
    subject: 'Burning Sky contact form message',
    content: [{ type: 'text/plain', value: `Burning Sky contact form message\n\nName: ${input.name}\n\n${input.message}` }],
    mail_settings: { footer: { enable: false } },
    tracking_settings: {
      click_tracking: { enable: false, enable_text: false },
      open_tracking: { enable: false },
      subscription_tracking: { enable: false },
      ganalytics: { enable: false },
    },
  };
  const mailDeadline = providerDeadline();
  try {
    const mailResponse = await fetchImpl(SENDGRID_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.SENDGRID_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: mailDeadline.signal,
    });
    void discard(mailResponse.body);
    if (mailResponse.status !== 202) return error(503, 'unavailable', origin);
  } catch {
    return error(503, 'unavailable', origin);
  } finally {
    mailDeadline.clear();
  }
  return response(202, { ok: true }, origin);
}

export function createWorker(options = {}) {
  return { fetch: (request, env) => handle(request, env, options) };
}

export default createWorker();
