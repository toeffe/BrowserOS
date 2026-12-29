import { defineConfig } from 'vitest/config';

// Single config for both Vite (build/dev) and Vitest (unit tests).
// Playwright has its own config (playwright.config.ts) and runs against
// the production build via `vite preview`.
//
// Cross-origin isolation (docs/INTEGRATION_PLAN.md §2): dev and preview send
// the same COOP/COEP headers the production service worker adds, so the
// isolation-dependent paths (SharedArrayBuffer-capable WASM threads) are
// exercised locally — including by the e2e suite. GitHub Pages cannot send
// these headers; there, public/sw.js supplies them instead.
const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  server: {
    headers: isolationHeaders,
  },
  preview: {
    headers: isolationHeaders,
  },
  build: {
    target: 'es2022',
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    exclude: ['e2e/**', 'node_modules/**', 'dist/**', '.cache/**', 'logs/**'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      // Plan §5.1: at least 90% lines and branches for the new kernel, agent
      // and AI service code — the modules phases 1–4 added. The rest of the
      // app (UI apps, desktop glue, services) is exercised by the e2e suite.
      include: ['src/kernel/**/*.ts', 'src/agent/**/*.ts', 'src/services/ai/**/*.ts'],
      thresholds: { lines: 90, branches: 90 },
    },
  },
});