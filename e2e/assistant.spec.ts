// Phase 4 assistant e2e (docs/INTEGRATION_PLAN.md §4 "Done when"): the typed
// command path end to end on the production build. Every done-when utterance
// runs through the real deterministic parser — no model is loaded, which is
// exactly the point of §4.1: OS control works before (and without) any LLM.
//
// Every wait targets the *effect* of a command (a window, a file, the theme,
// the confirm panel) — never an intermediate UI state — because turns are
// milliseconds old and a Send-enabled check cannot tell "not started" from
// "finished". The voice half of the done-when list needs a loaded model (the
// mic gate drops utterances without one) and real sanoASR inference; that
// runs under the model suites (test:models / test:eval), not here.

import { expect, type Page, test } from '@playwright/test';

interface UiWindowInfo {
  pid: number;
  appId: string;
  minimized: boolean;
  maximized: boolean;
}

interface Outcome {
  ok: boolean;
  value?: unknown;
  error?: { code: string; message: string };
}

interface NovaosBridge {
  launch(appId: string, args?: Record<string, unknown>): number;
  windows(): UiWindowInfo[];
  call(appId: string, method: string, params: Record<string, unknown>): Promise<Outcome>;
}

/** Boot the desktop and open the assistant; returns nothing to assert. */
async function bootAssistant(page: Page): Promise<void> {
  await page.goto('/');
  await page.waitForSelector('footer.nova-taskbar');
  await page.waitForFunction(() => 'novaos' in window);
  await page.evaluate(() => {
    const scope = window as unknown as { novaos?: NovaosBridge };
    scope.novaos?.launch('assistant');
  });
  await expect(page.locator('.nova-assistant')).toBeVisible();
  // The chip's data-state only appears with the worker's first status push,
  // which loadState() sends after settings + chats are on disk — so submits
  // below cannot race the chat load. No model is loaded (§4.1, §4.5).
  await expect(page.locator('.nova-assist-chip')).toHaveAttribute('data-state', 'idle');
  await expect(page.locator('.nova-assist-chip')).toContainText('No model');
}

/** Type one utterance and send it. */
async function ask(page: Page, text: string): Promise<void> {
  await page.fill('.nova-assist-input', text);
  await page.press('.nova-assist-input', 'Enter');
}

/** The text of the last assistant bubble in the transcript. */
async function lastReply(page: Page): Promise<string> {
  const bubbles = page.locator('.nova-assist-msg-assistant .nova-assist-msg-text');
  await expect(bubbles.last()).toBeVisible({ timeout: 15_000 });
  return bubbles.last().innerText();
}

/** One syscall as the assistant manifest (it declares fs.read etc.). */
async function assistantCall(page: Page, method: string, params: Record<string, unknown>): Promise<Outcome> {
  return page.evaluate(async (input) => {
    const scope = window as unknown as { novaos?: NovaosBridge };
    const api = scope.novaos;
    if (api === undefined) throw new Error('window.novaos vanished');
    return api.call('assistant', input.method, input.params);
  }, { method, params });
}

/** Names of the entries the assistant's fs sees at `/home/user`. */
async function homeEntries(page: Page): Promise<string[]> {
  const outcome = await assistantCall(page, 'fs.readdir', { path: '/home/user' });
  if (!outcome.ok) throw new Error(`fs.readdir failed: ${JSON.stringify(outcome.error)}`);
  const value = outcome.value as { entries: { name: string; type: string }[] };
  return value.entries.map((entry) => entry.name);
}

/** Wait until `name` shows up under /home/user (the command's effect). */
async function waitForEntry(page: Page, name: string): Promise<void> {
  await expect
    .poll(async () => (await homeEntries(page)).includes(name), { timeout: 10_000 })
    .toBe(true);
}

/** Wait until a window for `appId` is open. */
async function waitForWindow(page: Page, appId: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const windows = await page.evaluate(() => {
          const scope = window as unknown as { novaos?: NovaosBridge };
          return scope.novaos?.windows() ?? [];
        });
        return windows.some((w) => w.appId === appId);
      },
      { timeout: 10_000 },
    )
    .toBe(true);
}

test.describe('assistant typed commands', () => {
  test('opens the calculator', async ({ page }) => {
    await bootAssistant(page);
    await ask(page, 'open the calculator');
    await waitForWindow(page, 'calculator');
    await expect(page.locator('.nova-assist-msg-user')).toHaveText(/open the calculator/);
  });

  test('does the maths: 17 times 23', async ({ page }) => {
    await bootAssistant(page);
    await ask(page, 'what is 17 times 23');
    expect(await lastReply(page)).toContain('391');
  });

  test('makes a folder and a note, then opens the note', async ({ page }) => {
    await bootAssistant(page);
    await ask(page, 'make a folder called projects');
    await waitForEntry(page, 'projects');

    await ask(page, 'create a note saying buy milk');
    await waitForEntry(page, 'notes.txt');

    // The note exists with the jotted content.
    const read = await assistantCall(page, 'fs.read', { path: '/home/user/notes.txt' });
    expect(read.ok).toBe(true);
    const data = (read.value as { data?: unknown }).data;
    const text = typeof data === 'string' ? data : new TextDecoder().decode(data as Uint8Array);
    expect(text).toContain('buy milk');

    // "Open that note" resolves the demonstrative to the file just made.
    await ask(page, 'open that note');
    await expect(page.locator('section.nova-window[aria-label="Text Editor window"]')).toHaveCount(1, { timeout: 10_000 });
  });

  test('switches to dark mode', async ({ page }) => {
    await bootAssistant(page);
    await ask(page, 'switch to dark mode');
    await expect
      .poll(
        async () => {
          const outcome = await assistantCall(page, 'ui.appearance', {});
          return outcome.ok ? (outcome.value as { theme: string }).theme : 'pending';
        },
        { timeout: 10_000 },
      )
      .toBe('dark');
  });

  test('snaps the Files window to the left', async ({ page }) => {
    await bootAssistant(page);
    await ask(page, 'open files');
    await waitForWindow(page, 'files');

    await ask(page, 'snap files to the left');
    // The Files window hugs the left edge and covers the left half. (Match
    // the window by its aria-label: the transcript's "open files" bubble
    // would also match a hasText 'Files' filter.)
    const filesWindow = page.locator('section.nova-window[aria-label="Files window"]');
    await expect
      .poll(
        async () => {
          const rect = await filesWindow.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return { x: r.x, width: r.width, viewport: window.innerWidth };
          });
          return rect.x < 8 && Math.abs(rect.width - Math.floor(rect.viewport / 2)) < 8;
        },
        { timeout: 10_000 },
      )
      .toBe(true);
  });

  test('starts a tetris sprint', async ({ page }) => {
    await bootAssistant(page);
    await ask(page, 'start a tetris sprint');
    await waitForWindow(page, 'tetris');
  });

  test('asks before deleting a note, and Cancel keeps it', async ({ page }) => {
    await bootAssistant(page);
    await ask(page, 'create a note saying buy milk');
    await waitForEntry(page, 'notes.txt');

    await ask(page, 'delete the note');
    // The confirm panel appears with the exact action (plan §4.3).
    await expect(page.locator('.nova-assist-confirm')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.nova-assist-confirm-action')).toContainText('notes.txt');
    await page.locator('.nova-assist-confirm-row button', { hasText: 'Cancel' }).click();
    await expect(page.locator('.nova-assist-confirm')).toBeHidden();

    // Cancelling never touches the file.
    await waitForEntry(page, 'notes.txt');
  });

  test('hushes on request', async ({ page }) => {
    await bootAssistant(page);
    await ask(page, 'stop talking');
    expect(await lastReply(page)).toContain('quiet');
  });

  test('persists chats and restores without a model or mic', async ({ page }) => {
    await bootAssistant(page);
    await ask(page, 'what is 2 + 2');
    expect(await lastReply(page)).toContain('4');

    // The turn's finally block persists the transcript; poll until the fs
    // sees chats.json (the write committed), then give the layout's 400 ms
    // debounce time to land too — a pagehide-flushed IndexedDB write can be
    // torn down with the page, so the debounced save must already be there.
    await expect
      .poll(async () => (await assistantCall(page, 'fs.read', { path: '/home/user/.assistant/chats.json' })).ok, {
        timeout: 10_000,
      })
      .toBe(true);
    await page.waitForTimeout(600);

    // A reload restores the window from the layout (§4.5): the transcript
    // comes back from chats.json, and nothing loads.
    await page.reload();
    await page.waitForSelector('footer.nova-taskbar');
    await page.waitForFunction(() => 'novaos' in window);
    await expect(page.locator('.nova-assistant')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('.nova-assist-chip')).toContainText('No model');
    await expect(page.locator('.nova-assist-msg-assistant .nova-assist-msg-text').last()).toContainText('4');
    // The mic is off on restore.
    await expect(page.locator('.nova-assist-mic')).toHaveAttribute('aria-pressed', 'false');
  });
});
