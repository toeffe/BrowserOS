// Playwright configuration for the e2e suite. The webServer builds the app
// with `--mode test` (which keeps the window.novaos automation bridge in the
// bundle) and serves the production build via `vite preview`. Every run is
// headless; nothing here waits for input.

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
});
