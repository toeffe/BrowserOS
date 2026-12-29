// Phone-viewport check (docs/INTEGRATION_PLAN.md §5.1/§5.3): the desktop must
// come up and stay usable at 390 px (a phone) with touch input. The project
// that runs this spec is defined in playwright.config.ts ("phone"): Chromium,
// 390x844 viewport, hasTouch. Deliberately minimal — the full suite stays on
// the desktop viewport; this proves the layout holds on a narrow screen.

import { expect, test } from '@playwright/test';

/** The shape of `window.novaos` (dev/test builds only). */
interface NovaosBridge {
  launch(appId: string, args?: Record<string, unknown>): number;
}

test('boots the desktop at 390 px and the taskbar fits', async ({ page }) => {
  await page.goto('/');
  const bar = page.locator('footer.nova-taskbar');
  await expect(bar).toBeVisible();

  // Nothing spills past the viewport: the taskbar and the desktop surface
  // are exactly the viewport width, no horizontal scrolling.
  const box = await bar.boundingBox();
  expect(box?.width).toBeLessThanOrEqual(390);
  const scroll = await page.evaluate(() => ({
    x: document.documentElement.scrollWidth,
    w: window.innerWidth,
  }));
  expect(scroll.x).toBeLessThanOrEqual(scroll.w);

  // The automation bridge is present in this (test-mode) build.
  await page.waitForFunction(() => 'novaos' in window);
});

test('launches and closes an app by touch', async ({ page }) => {
  await page.goto('/');
  await page.waitForSelector('footer.nova-taskbar');

  await page.evaluate(() => {
    const scope = window as unknown as { novaos?: NovaosBridge };
    scope.novaos?.launch('terminal');
  });
  const win = page.locator('section.nova-window', { hasText: 'Terminal' });
  await expect(win).toHaveCount(1);

  // The window fits inside the narrow viewport.
  const box = await win.boundingBox();
  expect(box?.width).toBeLessThanOrEqual(390);

  // Touch the close control and the window goes away.
  await win.getByRole('button', { name: 'Close' }).tap();
  await expect(win).toHaveCount(0);
});
