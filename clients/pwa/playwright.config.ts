/**
 * Playwright config for the Moumantai E2E.
 *
 * `webServer` is deliberately NOT used. `scripts/with_server.py` owns the host
 * and the PWA server: it is the piece that drains their pipes, kills their whole
 * process tree on Windows, and can restart one of them mid-test through its
 * control socket — none of which Playwright's `webServer` does. So Playwright
 * only drives the browser, and everything it needs to find the running system
 * arrives in the environment:
 *
 *   PWA_URL              the PWA's origin (default matches the Taskfile port)
 *   MOUMANTAI_PORT       the host's device socket port
 *   DSH_HOME             the temp home the harness minted
 *   WITH_SERVER_CONTROL  the harness's control rendezvous file
 *
 * One worker, no parallelism: the suite drives a single host with one paired
 * device, and its steps are ordered.
 */
import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: './tests/e2e',
  // The steps of the core loop are ordered and share one page; parallel workers
  // would each pair their own device against one host.
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  // No retries, in CI either. This suite drives one real host with one paired
  // device through an ordered core loop: a step that only passes on the second
  // attempt is a race in the product, and a retry would hide exactly the defect
  // the suite exists to catch. Quarantine or fix a flaky step instead.
  retries: 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  // Installing an app runs a real `dsh plugin add`; a restart reboots the host.
  timeout: 180_000,
  expect: { timeout: 30_000 },
  outputDir: './test-results',
  use: {
    baseURL: process.env.PWA_URL ?? 'http://127.0.0.1:4183',
    trace: 'retain-on-failure',
    video: 'off',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        // Phone-shaped, because that is what the PWA is — but without touch
        // emulation, which only adds flake to a click.
        viewport: { width: 414, height: 896 },
      },
    },
  ],
})
