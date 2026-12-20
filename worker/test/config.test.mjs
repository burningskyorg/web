import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { experimental_readRawConfig } from 'wrangler';

function readConfig(filename) {
  const config = fileURLToPath(new URL(`../${filename}`, import.meta.url));
  assert.ok(existsSync(config), `Missing ${filename}`);
  // Normalize the TOML parser's null-prototype tables for strict comparison.
  return structuredClone(experimental_readRawConfig({ config }).rawConfig);
}

function limiter(namespace_id) {
  return [{ name: 'CONTACT_RATE_LIMITER', namespace_id, simple: { limit: 5, period: 60 } }];
}

test('staging keeps its own entry, browser origin and limiter', () => {
  assert.deepEqual(readConfig('wrangler.toml'), {
    name: 'burning-sky-contact',
    main: 'src/index.mjs',
    compatibility_date: '2026-12-18',
    workers_dev: true,
    preview_urls: false,
    vars: { ALLOWED_ORIGINS: 'https://burningskyorg.github.io' },
    observability: { enabled: false },
    ratelimits: limiter('2026121801'),
  });
});

test('production keeps its live endpoint, dashboard vars, and isolated entry and limiter', () => {
  assert.deepEqual(readConfig('wrangler.production.toml'), {
    name: 'burning-sky-contact-production',
    main: 'src/production.mjs',
    compatibility_date: '2026-12-18',
    workers_dev: true,
    preview_urls: false,
    keep_vars: true,
    observability: { enabled: false },
    ratelimits: limiter('2026121901'),
  });
});
