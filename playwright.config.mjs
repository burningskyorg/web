import { defineConfig, devices } from '@playwright/test';

const baseURL = 'http://127.0.0.1:8147';

export default defineConfig({
  testDir: './tests',
  testMatch: 'ux.spec.mjs',
  // Keep the loopback preview server from competing with simultaneous page loads.
  workers: 1,
  reporter: 'list',
  use: {
    baseURL,
    serviceWorkers: 'block',
    actionTimeout: 5000,
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile', use: { ...devices['Pixel 5'] } },
  ],
  webServer: {
    command: 'python3 tools/preview.py --port 8147',
    url: `${baseURL}/`,
    stderr: 'ignore',
  },
});
