// Phase 2 isolation checks (docs/INTEGRATION_PLAN.md §2): the e2e build is
// served with COOP/COEP (vite preview's headers — the same pair public/sw.js
// adds in production, where GitHub Pages cannot send them). Under that pair
// the document must be cross-origin isolated, the same-origin Tetris frame
// must join the isolation group, and cross-origin modules must still load:
// jsDelivr sends `Cross-Origin-Resource-Policy: cross-origin`, which COEP
// require-corp accepts.

import { expect, test, type Page } from '@playwright/test';

/** The shape of `window.novaos` (dev/test builds only). */
interface NovaosBridge {
  launch(appId: string, args?: Record<string, unknown>): number;
}

async function boot(page: Page): Promise<void> {
  await page.goto('/');
  await page.waitForSelector('footer.nova-taskbar');
  await page.waitForFunction(() => 'novaos' in window);
}

test('the document is cross-origin isolated', async ({ page }) => {
  await boot(page);
  const isolated = await page.evaluate(() => window.crossOriginIsolated);
  expect(isolated).toBe(true);
});

test('cross-origin modules load under require-corp (jsDelivr)', async ({ page }) => {
  await boot(page);
  // The definitive test from §2: a dynamic import of the jsDelivr-hosted
  // spellophone module from an isolated page. Under COEP require-corp a
  // subresource without a matching CORP header is blocked outright.
  const outcome = await page.evaluate(async () => {
    // A variable specifier keeps the module out of TypeScript's static
    // resolution (a literal URL would be type-checked against a nonexistent
    // declaration) while still being a real dynamic import at runtime.
    const url = 'https://cdn.jsdelivr.net/npm/@spelling-creator/spellophone@0.2.1/dist/browser.js';
    try {
      await import(url);
      return 'loaded';
    } catch (error) {
      return `blocked: ${String(error)}`;
    }
  });
  expect(outcome).toBe('loaded');
});

test('the Tetris frame joins the isolation group', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => {
    const scope = window as unknown as { novaos?: NovaosBridge };
    scope.novaos?.launch('tetris');
  });
  await page.waitForSelector('iframe.nova-tetris-frame');
  // COOP same-origin puts the same-origin iframe in the isolation group; the
  // frame's own document is only isolated once it has loaded, so poll.
  await expect
    .poll(() =>
      page.evaluate(() => {
        const frame = document.querySelector<HTMLIFrameElement>('iframe.nova-tetris-frame');
        return frame?.contentWindow?.crossOriginIsolated ?? null;
      }),
    )
    .toBe(true);
});
