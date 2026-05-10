/**
 * Playwright configuration — end-to-end tests for the PII Detection extension
 * (Task 25.1).
 *
 * Drives real Chromium with the unpacked `dist/` extension loaded, points
 * the extension at a LocalStack S3 endpoint, and asserts a Parquet object
 * lands under the expected partition key. See `e2e/README.md` for setup.
 *
 * Requirements validated by the suite: 1.1, 4.1, 4.3, 6.1, 6.2.
 */

import { defineConfig, devices } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Resolve `dist/` as an absolute path; Chromium's `--load-extension` arg
// rejects relative paths depending on the CWD at launch time.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_PATH = path.resolve(__dirname, 'dist');
const FIXTURE_PORT = Number(process.env.E2E_FIXTURE_PORT ?? 5174);

export default defineConfig({
  testDir: './e2e',
  // A single worker keeps LocalStack state deterministic across specs —
  // we assert on bucket contents and parallel uploads would race.
  workers: 1,
  fullyParallel: false,
  reporter: [['list']],
  timeout: 60_000,

  use: {
    baseURL: `http://localhost:${FIXTURE_PORT}`,
    trace: 'retain-on-failure',
  },

  // Serve the fixture HTML on a fixed port. `http-server` ships with most
  // dev boxes; we fall back to `npx` so contributors without a global
  // install can still run the suite.
  webServer: {
    command: `npx --yes http-server ./e2e/fixtures -p ${FIXTURE_PORT} -s`,
    port: FIXTURE_PORT,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },

  projects: [
    {
      name: 'chromium-extension',
      use: {
        ...devices['Desktop Chrome'],
        // MV3 service workers and `--load-extension` require a persistent,
        // headed-style context. `headless: false` is mandatory for extensions
        // on Chromium older than 128; we keep it off for compatibility.
        headless: false,
        launchOptions: {
          args: [
            `--disable-extensions-except=${EXTENSION_PATH}`,
            `--load-extension=${EXTENSION_PATH}`,
            // Lets the extension reach LocalStack without cert warnings.
            '--ignore-certificate-errors',
          ],
        },
      },
    },
  ],
});
