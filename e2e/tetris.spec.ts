// Phase 1 e2e: the vendored VibeTrisimo Tetris game as the first NovaOS app.
// The desktop is driven through the `window.novaos` automation bridge (same
// pattern as the smoke spec); the game is driven through `VibeBot`, the
// same-origin iframe's automation surface. Every wait is a poll, never a
// fixed sleep, so the suite stays headless and non-interactive.

import { expect, test, type Page } from '@playwright/test';

/** The shape of `window.novaos` (dev/test builds only). */
interface NovaosBridge {
  launch(appId: string, args?: Record<string, unknown>): number;
  processes(): Array<{ pid: number; state: string }>;
  windows(): Array<{ pid: number; appId: string; minimized: boolean; maximized: boolean }>;
  call(appId: string, method: string, params: Record<string, unknown>): Promise<{ ok: boolean }>;
}

/** `VibeBot.getStatus()` in the vendored game. */
interface TetrisStatus {
  /** idle | connecting | lobby | countdown | playing | post */
  phase: string;
  /** Network mode: solo | host | guest. */
  mode: string;
  /** Game mode: marathon | sprint | ultra | zen | versus. */
  playMode: string;
  code: string | null;
  myId: string;
  name: string;
  ready: boolean;
  ended: boolean;
  eliminated: boolean;
  paused: boolean;
  autoPlay: boolean;
  roster: Array<{ id: string; name: string; ready: boolean; alive: boolean; connected?: boolean }>;
  score: number;
  lines: number;
  level: number;
}

/** `VibeBot.getObservation()` — the live board snapshot (fields we use). */
interface TetrisObservation {
  phase: string;
  mode: string;
  playMode: string;
  code: string | null;
  myId: string;
  playing: boolean;
  piece: { type: string; m: number[][]; x: number; y: number; r: number } | null;
  hold: string | null;
  queue: string[];
  score: number;
  lines: number;
  level: number;
  over: boolean;
}

/** Boot the desktop and wait for the automation bridge. */
async function boot(page: Page): Promise<void> {
  await page.goto('/');
  await page.waitForSelector('footer.nova-taskbar');
  await page.waitForFunction(() => 'novaos' in window);
}

/** Launch an app through the bridge. */
async function launch(page: Page, appId: string, args?: Record<string, unknown>): Promise<void> {
  await page.evaluate(({ appId, args }) => {
    const scope = window as unknown as { novaos?: NovaosBridge };
    const api = scope.novaos;
    if (api === undefined) throw new Error('window.novaos vanished');
    api.launch(appId, args);
  }, { appId, args });
}

/** Wait until the game iframe is up and `VibeBot` is defined inside it. */
async function waitForBot(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const frame = document.querySelector<HTMLIFrameElement>('iframe.nova-tetris-frame');
    if (frame === null) return false;
    const inner = frame.contentWindow as { VibeBot?: unknown } | null;
    return inner !== null && typeof inner.VibeBot === 'object';
  });
}

/** A locator for elements inside the game iframe (clicks only, no JS). */
function frame(page: Page) {
  return page.frameLocator('iframe.nova-tetris-frame');
}

/** Call a `VibeBot` method inside the game iframe. */
async function callBot(page: Page, method: string, ...args: Array<string | boolean>): Promise<unknown> {
  return page.evaluate(({ method, args }) => {
    const iframe = document.querySelector<HTMLIFrameElement>('iframe.nova-tetris-frame');
    if (iframe === null) throw new Error('no tetris frame');
    const inner = iframe.contentWindow as {
      VibeBot?: Record<string, (...values: unknown[]) => unknown>;
    } | null;
    if (inner === null || inner.VibeBot === undefined) throw new Error('VibeBot not ready');
    const fn = inner.VibeBot[method];
    if (typeof fn !== 'function') throw new Error(`VibeBot.${method} is missing`);
    return fn.apply(inner.VibeBot, args);
  }, { method, args });
}

/** Read `VibeBot.getStatus()` (null if the frame is not up yet). */
async function tetrisStatus(page: Page): Promise<TetrisStatus | null> {
  return page.evaluate(() => {
    const iframe = document.querySelector<HTMLIFrameElement>('iframe.nova-tetris-frame');
    if (iframe === null) return null;
    const inner = iframe.contentWindow as { VibeBot?: { getStatus(): TetrisStatus } } | null;
    if (inner === null || inner.VibeBot === undefined) return null;
    return inner.VibeBot.getStatus();
  });
}

/** Read `VibeBot.getObservation()` (null if the frame is not up yet). */
async function tetrisObservation(page: Page): Promise<TetrisObservation | null> {
  return page.evaluate(() => {
    const iframe = document.querySelector<HTMLIFrameElement>('iframe.nova-tetris-frame');
    if (iframe === null) return null;
    const inner = iframe.contentWindow as { VibeBot?: { getObservation(): TetrisObservation } } | null;
    if (inner === null || inner.VibeBot === undefined) return null;
    return inner.VibeBot.getObservation();
  });
}

/** Poll `VibeBot.getStatus()` until `check` passes (never a fixed sleep). */
async function waitForStatus(
  page: Page,
  check: (status: TetrisStatus) => boolean,
  what: string,
  timeoutMs = 30_000,
): Promise<TetrisStatus> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const current = await tetrisStatus(page);
    if (current !== null && check(current)) return current;
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${what} (last: ${JSON.stringify(current)})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/** Poll `VibeBot.getObservation()` until `check` passes. */
async function waitForObservation(
  page: Page,
  check: (obs: TetrisObservation) => boolean,
  what: string,
  timeoutMs = 10_000,
): Promise<TetrisObservation> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const current = await tetrisObservation(page);
    if (current !== null && check(current)) return current;
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${what} (last: ${JSON.stringify(current)})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/** Wait until a solo/multiplayer match is actually running. */
async function waitForPlaying(page: Page, what: string): Promise<TetrisStatus> {
  return waitForStatus(page, (s) => s.phase === 'playing' && !s.paused, `${what} to reach playing`);
}

test('all four solo modes run; the keyboard moves the piece and Escape pauses', async ({ page }) => {
  // Four countdowns (~3.4s each) plus the keyboard checks.
  test.setTimeout(120_000);

  await boot(page);
  await launch(page, 'tetris');
  await waitForBot(page);

  const modes = ['marathon', 'sprint', 'ultra', 'zen'] as const;
  for (const mode of modes) {
    await callBot(page, 'solo', mode);
    await waitForStatus(
      page,
      (s) => s.phase === 'playing' && s.playMode === mode && s.mode === 'solo',
      `solo ${mode}`,
    );

    if (mode === 'marathon') {
      // Keyboard: the launch focus handoff gives the game iframe the keyboard,
      // so ArrowLeft reaches the game's own keydown handler.
      const before = await tetrisObservation(page);
      if (before === null || before.piece === null) throw new Error('no live piece at spawn');
      const x0 = before.piece.x;
      await page.keyboard.press('ArrowLeft');
      await waitForObservation(
        page,
        (obs) => obs.piece !== null && obs.piece.x < x0,
        'ArrowLeft to move the piece left',
      );

      // Pause toggle: Escape stays inside the game (the desktop only reacts
      // to Escape on its own document, and focus is in the iframe).
      await page.keyboard.press('Escape');
      await waitForStatus(page, (s) => s.paused === true, 'Escape to pause');
      await page.keyboard.press('Escape');
      await waitForStatus(page, (s) => s.paused === false, 'Escape to unpause');
    }
  }
});

test('touch pads move and rotate the piece when the window is narrow', async ({ page }) => {
  await boot(page);
  await launch(page, 'tetris');
  await waitForBot(page);
  await callBot(page, 'solo', 'marathon');
  await waitForPlaying(page, 'marathon solo');

  // The game hides the pads at iframe widths >= 900px, and the default window
  // (960x720) is above that. The bridge's ui.windows call is EPERM for tetris
  // (it declares no permissions), so resize by setting the window element's
  // style from the page — the same thing a manual layout tweak would do. The
  // pads are pinned to the iframe's bottom edge, so the window must also sit
  // clear of the taskbar (48px at the bottom of a 720px viewport), or the
  // bottom pad row is occluded and unclickable.
  await page.evaluate(() => {
    const win = document.querySelector('section[aria-label="VibeTrisimo window"]');
    if (win === null) throw new Error('no tetris window');
    const el = win as HTMLElement;
    el.style.width = '700px';
    el.style.top = '8px';
    el.style.height = '560px';
  });

  const leftPad = frame(page).locator('#pads button[data-act="left"]');
  await expect(leftPad).toBeVisible({ timeout: 10_000 });

  // The pad handlers have no isTrusted gate, so a synthetic click works.
  const before = await tetrisObservation(page);
  if (before === null || before.piece === null) throw new Error('no live piece for the pads');
  const x0 = before.piece.x;
  const r0 = before.piece.r;
  await leftPad.click();
  await waitForObservation(
    page,
    (obs) => obs.piece !== null && obs.piece.x < x0,
    'pad left to move the piece',
  );

  await frame(page).locator('#pads button[data-act="rotCw"]').click();
  await waitForObservation(
    page,
    (obs) => obs.piece !== null && obs.piece.r !== r0,
    'pad rotCw to rotate the piece',
  );
});

test('closing the window removes the game iframe, stopping audio and peers', async ({ page }) => {
  // Plan §1.7: Close removes the iframe, which stops the game's audio and
  // peer connections. The local half is assertable here; the other-player
  // half (normal disconnect, host succession) needs the relay path and is
  // blocked in docs/BLOCKED.md (expired turn.t-tek.dev certificate).
  await boot(page);
  await launch(page, 'tetris');
  await waitForBot(page);
  await callBot(page, 'solo', 'marathon');
  await waitForPlaying(page, 'marathon solo');

  await page.locator('section[aria-label="VibeTrisimo window"] button[aria-label="Close"]').click();
  await expect(page.locator('iframe.nova-tetris-frame')).toHaveCount(0);
  await expect(page.locator('section[aria-label="VibeTrisimo window"]')).toHaveCount(0);
});

test('an invite link launches tetris inside the desktop and cleans the url', async ({ page }) => {
  await page.goto('/?app=tetris&lobby=ABCDE');
  await page.waitForSelector('footer.nova-taskbar');
  await page.waitForSelector('section[aria-label="VibeTrisimo window"]');

  // The glue reads the lobby code from location.search and puts it on the
  // iframe src. The code is fake, so the game's join attempt may fail — that
  // is fine; this test only asserts the launch wiring.
  await expect(page.locator('iframe.nova-tetris-frame')).toHaveAttribute('src', /lobby=ABCDE/);
  await waitForBot(page);

  // main.ts strips the invite query once the app is launched.
  await expect.poll(() => page.url()).not.toContain('?');
});

test('reloading the page restores the game window from the saved layout', async ({ page }) => {
  await boot(page);
  await launch(page, 'tetris');
  await waitForBot(page);
  await callBot(page, 'solo', 'marathon');
  await waitForPlaying(page, 'marathon solo');

  // The desktop persists the scene on window changes (debounced) and again at
  // pagehide; by the time the match is playing the save has landed.
  await page.reload();

  await expect(page.locator('section[aria-label="VibeTrisimo window"]')).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.locator('section.nova-window')).toHaveCount(1);
  await waitForBot(page);
});

test('switching windows never reloads the game', async ({ page }) => {
  // Calculator first, tetris last: tetris holds the focus, so the Ctrl+`
  // combo — forwarded by the glue from the iframe document to the parent —
  // cycles the desktop focus to the calculator.
  await boot(page);
  await launch(page, 'calculator');
  await launch(page, 'tetris');
  await waitForBot(page);
  await callBot(page, 'solo', 'marathon');
  await waitForPlaying(page, 'marathon solo');

  // Park a marker inside the game iframe.
  await page.evaluate(() => {
    const iframe = document.querySelector<HTMLIFrameElement>('iframe.nova-tetris-frame');
    if (iframe === null) throw new Error('no tetris frame');
    const inner = iframe.contentWindow;
    if (inner === null) throw new Error('no iframe window');
    (inner as { __marker?: number }).__marker = 424242;
  });

  await page.keyboard.press('Control+Backquote');

  // The iframe was never reloaded: the marker and the live match survive the
  // switch, and the calculator took the focus.
  const marker = await page.evaluate(() => {
    const iframe = document.querySelector<HTMLIFrameElement>('iframe.nova-tetris-frame');
    const inner = iframe?.contentWindow as { __marker?: number } | null;
    return inner?.__marker ?? null;
  });
  expect(marker).toBe(424242);

  const obs = await tetrisObservation(page);
  expect(obs?.phase).toBe('playing');
  expect(obs?.piece).not.toBeNull();

  await expect(page.locator('section[aria-label="Calculator window"]')).toHaveCount(1);
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null), {
      timeout: 3_000,
    })
    .toBe('Calculator window');
});

test('two browser contexts can host, join, play and rematch', async ({ browser }) => {
  // Two full desktop boots, PeerJS signaling, two countdowns and a rematch
  // countdown — generous, but every wait is a poll.
  test.setTimeout(180_000);

  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();

  await boot(pageA);
  await boot(pageB);
  await launch(pageA, 'tetris');
  await launch(pageB, 'tetris');
  await waitForBot(pageA);
  await waitForBot(pageB);

  // A hosts: the room code shows up once the PeerJS connection opens.
  await callBot(pageA, 'host');
  const hostStatus = await waitForStatus(
    pageA,
    (s) =>
      s.mode === 'host' &&
      typeof s.code === 'string' &&
      s.code.length === 5 &&
      s.phase === 'lobby',
    'host room to open',
  );

  // B joins with that code and waits for the roster to include both players.
  await callBot(pageB, 'join', hostStatus.code ?? '');
  await waitForStatus(
    pageB,
    (s) => s.mode === 'guest' && s.phase === 'lobby' && s.roster.length === 2,
    'guest to join the lobby',
  );
  await callBot(pageB, 'ready', true);

  // The host must start explicitly: the glue iframe has no `?bot=1`, so the
  // game's arm-timer auto-start never fires, and `start()` silently bails
  // while the start button is still disabled — retry until it sticks.
  const startDeadline = Date.now() + 30_000;
  let started = false;
  while (!started && Date.now() < startDeadline) {
    await callBot(pageA, 'start');
    const s = await tetrisStatus(pageA);
    started = s !== null && (s.phase === 'countdown' || s.phase === 'playing');
    if (!started) await new Promise((resolve) => setTimeout(resolve, 300));
  }
  if (!started) throw new Error('the host never started the match');

  await waitForStatus(pageA, (s) => s.phase === 'playing', 'host match', 45_000);
  await waitForStatus(pageB, (s) => s.phase === 'playing', 'guest match', 45_000);

  // Force the end: hard-drop spam tops both boards out; the host resolves
  // the winner and broadcasts it, so both sessions land in `post`.
  const endDeadline = Date.now() + 60_000;
  let ended = false;
  while (!ended && Date.now() < endDeadline) {
    await callBot(pageA, 'act', 'hard');
    await callBot(pageB, 'act', 'hard');
    const [sa, sb] = await Promise.all([tetrisStatus(pageA), tetrisStatus(pageB)]);
    ended = sa !== null && sb !== null && sa.phase === 'post' && sb.phase === 'post';
    if (!ended) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!ended) throw new Error('the match never ended');

  // Both players ask for a rematch (one-shot per player per match, but
  // `applyWin` reset the ready flags), so the countdown runs again.
  await callBot(pageA, 'rematch');
  await callBot(pageB, 'rematch');
  await waitForStatus(pageA, (s) => s.phase === 'playing', 'rematch on the host', 45_000);
  await waitForStatus(pageB, (s) => s.phase === 'playing', 'rematch on the guest', 45_000);
});



