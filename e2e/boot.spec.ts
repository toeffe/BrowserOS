// Phase 2 boot check (docs/INTEGRATION_PLAN.md §2): the desktop comes up on
// Chromium, Firefox and WebKit (Playwright's WebKit stands in for Safari).
// Deliberately minimal — the same spec runs in three browser projects, so
// nothing browser-specific or app-specific lives here beyond one app launch
// that proves the worker pipeline works on the engine.

import { expect, test } from '@playwright/test';

/** The shape of `window.novaos` (dev/test builds only). */
interface NovaosBridge {
  launch(appId: string, args?: Record<string, unknown>): number;
}

test('boots the desktop and launches an app', async ({ page }) => {
  await page.goto('/');
  await page.waitForSelector('footer.nova-taskbar');

  // The automation bridge is present in this (test-mode) build.
  await page.waitForFunction(() => 'novaos' in window);

  await page.evaluate(() => {
    const scope = window as unknown as { novaos?: NovaosBridge };
    scope.novaos?.launch('terminal');
  });
  await expect(page.locator('section.nova-window', { hasText: 'Terminal' })).toHaveCount(1);
});
