// Playwright configuration for the e2e suite. The webServer builds the app
// with `--mode test` (which keeps the window.novaos automation bridge in the
// bundle) and serves the production build via `vite preview` — which also
// sends the COOP/COEP headers, so the whole Chromium suite runs under
// cross-origin isolation (docs/INTEGRATION_PLAN.md §2). The full suite stays
// Chromium-only; the minimal boot spec additionally runs under Firefox and
// WebKit (Playwright's stand-in for Safari) in dedicated projects.
//
// Browser downloads live under .cache/ms-playwright; `npm run test:e2e` goes
// through scripts/run-e2e.mjs, which points Playwright there.

import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  use: {
    baseURL: 'http://localhost:4173',
  },
  webServer: {
    command: 'vite build --mode test && vite preview --port 4173 --strictPort',
    url: 'http://localhost:4173',
    timeout: 120_000,
  },
  projects: [
    // The full suite — Chromium only.
    { name: 'chromium' },
    // Boot checks on the other engines; the same minimal spec, one each.
    { name: 'firefox-boot', use: { browserName: 'firefox' }, testMatch: 'boot.spec.ts' },
    { name: 'webkit-boot', use: { browserName: 'webkit' }, testMatch: 'boot.spec.ts' },
  ],
});
