import { defineConfig } from 'vitest/config';

// Single config for both Vite (build/dev) and Vitest (unit tests).
// Playwright has its own config (playwright.config.ts) and runs against
// the production build via `vite preview`.
export default defineConfig({
  build: {
    target: 'es2022',
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    exclude: ['e2e/**', 'node_modules/**', 'dist/**', '.cache/**', 'logs/**'],
  },
});