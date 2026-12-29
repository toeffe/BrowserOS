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

/**
 * Absolute path to the fake-microphone WAV fixture (a short SAPI sentence
 * plus trailing silence, e2e/fixtures/voice.wav). Derived from the config
 * file's own URL — no Node types are available in this file (tsconfig has
 * `"types": []`). Windows file URLs keep a leading slash before the drive
 * letter; everything else is a plain POSIX path.
 */
function voiceFixturePath(): string {
  const url = new URL('./e2e/fixtures/voice.wav', import.meta.url);
  let path = decodeURIComponent(url.href).replace(/^file:\/\//, '');
  if (/^\/[A-Za-z]:/.test(path)) path = path.slice(1);
  return path;
}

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
    // The full suite — Chromium only. The media flags serve the ai spec's
    // microphone test: Chromium's fake capture device plays the fixture WAV
    // into getUserMedia, the autoplay policy lets the AudioContext resume
    // without a user gesture, and the permission grant skips the prompt.
    // They are inert for every other spec. phone.spec.ts belongs to the
    // dedicated phone project below — here it would run at the desktop
    // viewport and assert the wrong layout.
    {
      name: 'chromium',
      testIgnore: 'phone.spec.ts',
      use: {
        permissions: ['microphone'],
        launchOptions: {
          args: [
            '--use-fake-device-for-media-stream',
            // Headless Chromium rejects getUserMedia with NotSupportedError
            // unless the permission UI is faked too — verified by flag matrix
            // probe, and the grant alone (use.permissions) does not help.
            '--use-fake-ui-for-media-stream',
            `--use-file-for-fake-audio-capture=${voiceFixturePath()}`,
            '--autoplay-policy=no-user-gesture-required',
          ],
        },
      },
    },
    // Boot checks on the other engines; the same minimal spec, one each.
    { name: 'firefox-boot', use: { browserName: 'firefox' }, testMatch: 'boot.spec.ts' },
    { name: 'webkit-boot', use: { browserName: 'webkit' }, testMatch: 'boot.spec.ts' },
    // Phone viewport (plan §5.1): Chromium at 390x844 with touch — a minimal
    // spec proving the layout stays usable on a phone. The full suite runs on
    // the desktop viewport only.
    {
      name: 'phone',
      use: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
      testMatch: 'phone.spec.ts',
    },
  ],
});
