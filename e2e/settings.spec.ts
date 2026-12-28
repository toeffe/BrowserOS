// Phase 2: the factory reset sweeps the state that lives outside the VFS —
// the vendored Tetris game's localStorage keys (vibetrisimo-*), the future
// assistant's keys (minimind.*) and the model caches — and the Settings UI
// shows the model-cache size separately from the VFS usage numbers.

import { expect, test } from '@playwright/test';

/** The shape of `window.novaos` (dev/test builds only). */
interface NovaosBridge {
  launch(appId: string, args?: Record<string, unknown>): number;
}

test('reset everything sweeps app storage and model caches', async ({ page }) => {
  await page.goto('/');
  await page.waitForSelector('footer.nova-taskbar');
  await page.waitForFunction(() => 'novaos' in window);

  // Seed the state a reset is expected to sweep: Tetris and assistant
  // localStorage keys, an unrelated key that must survive, and a fake
  // model-cache entry with a known size (2048 bytes → "2.0 KB"). The entry
  // carries no Content-Length, which exercises the blob-size fallback.
  await page.evaluate(async () => {
    localStorage.setItem('vibetrisimo-test-key', 'x');
    localStorage.setItem('minimind.test-key', 'y');
    localStorage.setItem('unrelated-key', 'keep-me');
    const cache = await caches.open('paradee-1.3');
    await cache.put('/seed.bin', new Response(new Uint8Array(2048)));
  });

  await page.evaluate(() => {
    const scope = window as unknown as { novaos?: NovaosBridge };
    scope.novaos?.launch('settings');
  });

  // The usage numbers settle and the model cache is measured separately.
  await expect(page.locator('.nova-settings-usage')).not.toHaveText('Reading usage…');
  await expect(page.locator('.nova-settings-model-cache')).toHaveText('Model cache: 2.0 KB');

  // Confirm the reset through the dialog.
  await page.locator('.nova-settings-danger').click();
  await page.locator('.nova-dialog-confirm').click();

  // The swept keys are gone; the unrelated key survives.
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('vibetrisimo-test-key')))
    .toBe(null);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('minimind.test-key')))
    .toBe(null);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('unrelated-key')))
    .toBe('keep-me');
  await expect
    .poll(() => page.evaluate(() => caches.keys()))
    .not.toContain('paradee-1.3');
  await expect(page.locator('.nova-settings-model-cache')).toHaveText('Model cache: empty');
  await expect(page.locator('.nova-settings-status')).toHaveText(/was reset/);
});
