// Stability check (docs/INTEGRATION_PLAN.md §5.3 "Stability"): open and close
// each new app many times and prove nothing is left behind. Workers, Audio
// Contexts and MediaStreamTracks are not observable from the page, so the
// assertions here are the strongest ones the DOM and the kernel expose:
//   - every window is gone after Close (count back to 0),
//   - no iframe survives (the Tetris frame is removed with the window),
//   - no LIVE process survives: every worker is terminated on close. The
//     kernel's table deliberately keeps exited records for inspection (the
//     task manager renders them, the agent's process list filters them),
//     so "leftover" means a process still running, not a table entry.
// Mic tracks released on kill are covered by e2e/ai.spec.ts; audio stopping
// on Close is covered by e2e/tetris.spec.ts.

import { expect, test } from '@playwright/test';

interface ProcessInfo {
  pid: number;
  owner: string;
  state: string;
}

interface NovaosBridge {
  launch(appId: string, args?: Record<string, unknown>): number;
  processes(): ProcessInfo[];
}

/** The two apps added by the integration (plan §1, §4); both open windows. */
const NEW_APPS = ['tetris', 'assistant'] as const;
/** Plan §5.3 asks for 20 open/close cycles per app. */
const CYCLES = 20;

test('open and close each new app 20 times with no leftovers', async ({ page }) => {
  // Iframe boots, window teardown and process reaping repeat 40 times.
  test.setTimeout(300_000);

  await page.goto('/');
  await page.waitForSelector('footer.nova-taskbar');
  await page.waitForFunction(() => 'novaos' in window);

  // Exited processes stay in the kernel's table for inspection, so the
  // "nothing is left behind" signal is the count of LIVE processes.
  const countLiveProcesses = (): Promise<number> =>
    page.evaluate(() => {
      const scope = window as unknown as { novaos?: NovaosBridge };
      const infos = scope.novaos?.processes() ?? [];
      return infos.filter((p) => p.state !== 'exited').length;
    });
  const baseline = await countLiveProcesses();

  for (const appId of NEW_APPS) {
    for (let cycle = 0; cycle < CYCLES; cycle++) {
      await page.evaluate((id) => {
        const scope = window as unknown as { novaos?: NovaosBridge };
        scope.novaos?.launch(id);
      }, appId);

      const win = page.locator('section.nova-window');
      await expect(win).toHaveCount(1, { timeout: 15_000 });
      if (appId === 'tetris') {
        // The game frame is up inside the window (loads the vendored game).
        await expect(page.locator('iframe.nova-tetris-frame')).toHaveCount(1, { timeout: 30_000 });
      }

      // Close through the window's real control, then the DOM must be clean.
      await win.getByRole('button', { name: 'Close' }).click();
      await expect(win).toHaveCount(0);
      await expect(page.locator('iframe')).toHaveCount(0);
    }

    // Process reaping is asynchronous (SIGTERM grace); poll until no live
    // process remains — a closed app's worker cannot linger.
    await expect
      .poll(countLiveProcesses, { timeout: 15_000, message: `live processes after ${appId} cycles` })
      .toBe(baseline);
  }
});
