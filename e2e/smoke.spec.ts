// Phase 0 smoke test: boot the real desktop on the production build, launch
// apps through the dev/test automation bridge, and prove the stable z-order:
// a JS variable inside an iframe must survive ten focus switches (the old
// re-append approach reloaded the iframe on every focus change).

import { expect, test } from '@playwright/test';

/** The shape of `window.novaos` (dev/test builds only). */
interface NovaosBridge {
  launch(appId: string, args?: Record<string, unknown>): number;
  processes(): Array<{ pid: number; state: string }>;
  windows(): Array<{ pid: number; appId: string; minimized: boolean; maximized: boolean }>;
  call(appId: string, method: string, params: Record<string, unknown>): Promise<{ ok: boolean }>;
}

test('boots the desktop, launches apps, and keeps iframe state across focus switches', async ({ page }) => {
  await page.goto('/');
  await page.waitForSelector('footer.nova-taskbar');

  // The automation bridge is present in this (test-mode) build.
  await page.waitForFunction(() => 'novaos' in window);

  // Launch two apps through the bridge; both windows appear.
  await page.evaluate(() => {
    const scope = window as unknown as { novaos?: NovaosBridge };
    scope.novaos?.launch('terminal');
    scope.novaos?.launch('calculator');
  });
  await expect(page.locator('section.nova-window')).toHaveCount(2);
  await expect(page.locator('section.nova-window', { hasText: 'Terminal' })).toHaveCount(1);

  // The bridge sees the processes and the windows.
  const bridgeState = await page.evaluate(() => {
    const scope = window as unknown as { novaos?: NovaosBridge };
    const api = scope.novaos;
    if (api === undefined) throw new Error('window.novaos vanished');
    return { processes: api.processes(), windows: api.windows() };
  });
  expect(bridgeState.windows).toHaveLength(2);
  expect(bridgeState.processes.length).toBeGreaterThanOrEqual(2);

  // The bridge enforces permissions: spin declares no capabilities, so its
  // ui.windows call must come back refused (EPERM at the gateway).
  const outcome = await page.evaluate(async () => {
    const scope = window as unknown as { novaos?: NovaosBridge };
    const api = scope.novaos;
    if (api === undefined) throw new Error('window.novaos vanished');
    return api.call('spin', 'ui.windows', {});
  });
  expect(outcome.ok).toBe(false);

  // Park an iframe with a JS variable inside the Terminal window's body.
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const host = document.querySelector('section[aria-label="Terminal window"] .nova-window-body');
        if (host === null) {
          reject(new Error('no terminal window body'));
          return;
        }
        const frame = document.createElement('iframe');
        frame.srcdoc = '<!doctype html><html><body><script>window.marker = 12345;</script></body></html>';
        frame.addEventListener('load', () => resolve(), { once: true });
        host.append(frame);
      }),
  );

  // Ten focus switches (Ctrl+Backquote is the guaranteed Alt-Tab fallback).
  // With the z-index ladder, windows are never re-appended, so the iframe
  // keeps its DOM position and its JS state.
  for (let i = 0; i < 10; i += 1) {
    await page.keyboard.press('Control+Backquote');
    await page.waitForTimeout(20);
  }

  const marker = await page.evaluate(() => {
    const frame = document.querySelector('iframe');
    const inner = frame?.contentWindow as unknown as { marker?: number } | undefined;
    return inner?.marker ?? null;
  });
  expect(marker).toBe(12345);
});
