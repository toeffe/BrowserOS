// Phase 3 ai e2e (docs/INTEGRATION_PLAN.md §3 Done-when): the test page
// loads MiniMind-3, streams a reply, speaks it, transcribes the fixed WAV
// fixture and cancels each; killing the owning process releases the mic.
//
// The specs drive the real syscall gateway through the dev/test bridge:
// `bridge.call('ai-test', …)` runs as pid 0, so every ai push is mirrored
// onto `window.novaos.aiEvents()` by main.ts, and `aiState()` reports the
// live engine state. The microphone runs against Chromium's fake capture
// device (playwright.config.ts serves e2e/fixtures/voice.wav into
// getUserMedia), so the transcription is real sanoASR inference on a real
// WAV — no mocking anywhere.
//
// These are the slow tests of the suite: the LLM model loads from /models/,
// the speech engine downloads from jsDelivr + Hugging Face on first use, and
// sanoASR loads its worker + .rtw model. Timeouts below reflect that.

import { expect, type Page, test } from '@playwright/test';

/** One push on the 'ai' topic (mirrors AiPush in src/services/ai/service.ts). */
type AiPush =
  | { event: 'load.progress'; modelId: string; loaded: number; total: number }
  | { event: 'load.ready'; modelId: string }
  | { event: 'load.error'; modelId: string; message: string }
  | { event: 'gen.delta'; jobId: string; content?: string; reasoning?: string }
  | { event: 'gen.done'; jobId: string; content: string; reasoning: string; aborted: boolean }
  | { event: 'gen.error'; jobId: string; message: string }
  | { event: 'speech.start' }
  | { event: 'speech.end' }
  | { event: 'speech.error'; message: string }
  | { event: 'asr.state'; state: string }
  | { event: 'asr.text'; text: string }
  | { event: 'asr.hush' };

/** Live engine state (mirrors AiState in src/services/ai/service.ts). */
interface AiState {
  modelLoaded: boolean;
  loadedModelId: string | null;
  generating: boolean;
  speaking: boolean;
  micOn: boolean;
}

type Outcome = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string } };

/** The shape of `window.novaos` (dev/test builds only). */
interface Bridge {
  launch(appId: string, args?: Record<string, unknown>): number;
  call(appId: string, method: string, params: Record<string, unknown>): Promise<Outcome>;
  aiEvents(): AiPush[];
  aiState(): AiState;
}

/** Real-model work is slow; the 30 s global timeout does not fit. */
test.describe.configure({ timeout: 300_000 });

/** Fail loudly if the bridge is missing (it lives only in dev/test builds). */
async function requireBridge(page: Page): Promise<void> {
  await page.evaluate(() => {
    const api = (window as unknown as { novaos?: Bridge }).novaos;
    if (api === undefined) throw new Error('window.novaos vanished');
  });
}

/** One ai syscall as the ai-test manifest, through the real gateway. */
async function aiCall(page: Page, method: string, params: Record<string, unknown>): Promise<Outcome> {
  return page.evaluate(async (input) => {
    const api = (window as unknown as { novaos?: Bridge }).novaos;
    if (api === undefined) throw new Error('window.novaos vanished');
    return api.call('ai-test', input.method, input.params);
  }, { method, params });
}

/** All ai pushes seen so far, oldest first. */
async function aiEvents(page: Page): Promise<AiPush[]> {
  return page.evaluate(() => {
    const api = (window as unknown as { novaos?: Bridge }).novaos;
    return api?.aiEvents() ?? [];
  });
}

/** The live engine state. */
async function aiState(page: Page): Promise<AiState> {
  return page.evaluate(() => {
    const api = (window as unknown as { novaos?: Bridge }).novaos;
    if (api === undefined) throw new Error('window.novaos vanished');
    return api.aiState();
  });
}

/** Wait until a matching push shows up in the mirrored event list. */
async function waitForEvent(page: Page, event: string, jobId?: string, timeout = 60_000): Promise<void> {
  await page.waitForFunction(
    (want) => {
      const api = (window as unknown as { novaos?: Bridge }).novaos;
      const events = api?.aiEvents() ?? [];
      return events.some(
        (push) => push.event === want.event && (want.jobId === undefined || ('jobId' in push && push.jobId === want.jobId)),
      );
    },
    { event, jobId },
    { timeout },
  );
}

/** The nth push of one kind (1-based), or undefined. */
function nth(events: AiPush[], event: string, n: number): AiPush | undefined {
  let seen = 0;
  for (const push of events) {
    if (push.event !== event) continue;
    seen += 1;
    if (seen === n) return push;
  }
  return undefined;
}

function jobIdOf(push: AiPush): string | undefined {
  return 'jobId' in push ? push.jobId : undefined;
}

/**
 * Load MiniMind-3 and wait until it is ready. The mic's busy gate drops
 * every chunk while no model is loaded (upstream behaviour: `!wllama` is
 * busy, .cache/upstream/LLM/app.js), so the transcription test loads the
 * model first.
 */
async function loadModel(page: Page): Promise<void> {
  const load = await aiCall(page, 'ai.load', { modelId: 'minimind-3' });
  expect(load.ok).toBe(true);
  await waitForEvent(page, 'load.ready', undefined, 180_000);
  const loadError = nth(await aiEvents(page), 'load.error', 1);
  if (loadError?.event === 'load.error') throw new Error(`ai.load failed: ${loadError.message}`);
  const state = await aiState(page);
  expect(state.modelLoaded).toBe(true);
  expect(state.loadedModelId).toBe('minimind-3');
}

test('loads MiniMind-3, streams a reply, speaks it and cancels generation and speech', async ({ page }) => {
  await page.goto('/');
  await page.waitForSelector('footer.nova-taskbar');
  await page.waitForFunction(() => 'novaos' in window);
  await requireBridge(page);

  // ---- ai.load: the bundled 68 MB MiniMind-3, progress → ready.
  await loadModel(page);

  // ---- ai.generate: one short reply, streamed as gen.delta then gen.done.
  const generate = await aiCall(page, 'ai.generate', {
    jobId: 'reply',
    messages: [{ role: 'user', content: 'Repeat after me: Hello from NovaOS.' }],
    params: { maxTokens: 64 },
  });
  expect(generate.ok).toBe(true);
  await waitForEvent(page, 'gen.done', 'reply', 180_000);
  const events = await aiEvents(page);
  const done = events.find((push) => push.event === 'gen.done' && jobIdOf(push) === 'reply');
  expect(done).toBeDefined();
  if (done?.event !== 'gen.done') throw new Error('gen.done missing');
  expect(done.aborted).toBe(false);
  expect(done.content.trim().length, `model returned empty content (reasoning: ${done.reasoning})`).toBeGreaterThan(0);
  expect(events.some((push) => push.event === 'gen.delta' && jobIdOf(push) === 'reply')).toBe(true);

  // ---- ai.speak: say the reply out loud. First use downloads the speech
  // engine (jsDelivr) and the Paradee model (Hugging Face).
  await aiCall(page, 'ai.speak', { text: done.content });
  await waitForEvent(page, 'speech.end', undefined, 240_000);
  const spoken = await aiEvents(page);
  const speechError = nth(spoken, 'speech.error', 1);
  if (speechError?.event === 'speech.error') throw new Error(`ai.speak failed: ${speechError.message}`);
  expect(nth(spoken, 'speech.start', 1)).toBeDefined();
  expect(nth(spoken, 'speech.end', 1)).toBeDefined();

  // ---- ai.hush: interrupt a second, longer speech run mid-flight.
  await aiCall(page, 'ai.speak', {
    text:
      'The quick brown fox jumps over the lazy dog. ' +
      'This sentence exists to give the hush command something to interrupt. ' +
      'Speech synthesis is fast, but not quite that fast.',
  });
  await page.waitForFunction(
    () => {
      const api = (window as unknown as { novaos?: Bridge }).novaos;
      return (api?.aiEvents() ?? []).filter((push) => push.event === 'speech.start').length >= 2;
    },
    undefined,
    { timeout: 30_000 },
  );
  await page.waitForTimeout(500); // let synthesis/playback get going
  const hush = await aiCall(page, 'ai.hush', {});
  expect(hush.ok).toBe(true);
  // The cancelled run resolves quietly — the app is still told it ended.
  await page.waitForFunction(
    () => {
      const api = (window as unknown as { novaos?: Bridge }).novaos;
      return (api?.aiEvents() ?? []).filter((push) => push.event === 'speech.end').length >= 2;
    },
    undefined,
    { timeout: 60_000 },
  );
  const afterHush = await aiEvents(page);
  expect(nth(afterHush, 'speech.error', 1)).toBeUndefined();

  // ---- ai.cancel: a long generation, aborted mid-stream, plus the EBUSY
  // rule for a second concurrent generate.
  await aiCall(page, 'ai.generate', {
    jobId: 'long',
    messages: [{ role: 'user', content: 'Write a very long story about the sea.' }],
    params: { maxTokens: 1024 },
  });
  await waitForEvent(page, 'gen.delta', 'long', 120_000);
  const busy = await aiCall(page, 'ai.generate', {
    jobId: 'second',
    messages: [{ role: 'user', content: 'Are you there?' }],
  });
  expect(busy.ok).toBe(false);
  if (busy.ok === false) expect(busy.error.code).toBe('EBUSY');
  const cancel = await aiCall(page, 'ai.cancel', { jobId: 'long' });
  expect(cancel.ok).toBe(true);
  await waitForEvent(page, 'gen.done', 'long', 60_000);
  const cancelledEvents = await aiEvents(page);
  const cancelled = cancelledEvents.find((push) => push.event === 'gen.done' && jobIdOf(push) === 'long');
  expect(cancelled).toBeDefined();
  if (cancelled?.event !== 'gen.done') throw new Error('gen.done missing');
  expect(cancelled.aborted).toBe(true);
});

test('transcribes the fixed WAV fixture through the microphone', async ({ page }) => {
  await page.goto('/');
  await page.waitForSelector('footer.nova-taskbar');
  await page.waitForFunction(() => 'novaos' in window);
  await requireBridge(page);

  // ---- The model must be loaded first: the mic's busy gate (upstream
  // behaviour) drops every captured chunk while no model is loaded.
  await loadModel(page);

  // ---- ai.listen {on}: the fake capture device feeds the fixture into
  // sanoASR; the turn-taking gate needs ~1 s of trailing silence (in the
  // fixture) before the transcript is dispatched.
  const on = await aiCall(page, 'ai.listen', { on: true });
  expect(on.ok).toBe(true);
  await waitForEvent(page, 'asr.text', undefined, 240_000);
  const events = await aiEvents(page);
  const transcript = events.find((push): push is Extract<AiPush, { event: 'asr.text' }> => push.event === 'asr.text');
  expect(transcript, 'no asr.text push arrived').toBeDefined();
  expect((transcript?.text ?? '').trim().length).toBeGreaterThan(0);
  const states = events
    .filter((push): push is Extract<AiPush, { event: 'asr.state' }> => push.event === 'asr.state')
    .map((push) => push.state);
  // The turn-taking flow: the mic notices speech before it transcribes.
  expect(states.some((state) => state.includes('Hearing'))).toBe(true);
  expect(states.some((state) => state.includes('Transcribing'))).toBe(true);

  // ---- ai.listen {off}: the session ends and the mic state follows.
  const off = await aiCall(page, 'ai.listen', { on: false });
  expect(off.ok).toBe(true);
  await expect
    .poll(async () => (await aiState(page)).micOn, { timeout: 30_000, message: 'mic still on after ai.listen {on: false}' })
    .toBe(false);
});

test('killing the owning process releases the microphone', async ({ page }) => {
  await page.goto('/');
  await page.waitForSelector('footer.nova-taskbar');
  await page.waitForFunction(() => 'novaos' in window);
  await requireBridge(page);

  // Launch the ai-test app with listen: its worker asks for the mic on init.
  const pid = await page.evaluate(() => {
    const api = (window as unknown as { novaos?: Bridge }).novaos;
    if (api === undefined) throw new Error('window.novaos vanished');
    return api.launch('ai-test', { listen: true });
  });
  expect(pid).toBeGreaterThan(0);
  await expect
    .poll(async () => (await aiState(page)).micOn, { timeout: 120_000, message: 'mic never came on' })
    .toBe(true);

  // Kill it through the Task Manager's proc.control capability.
  const killed = await page.evaluate(async (target) => {
    const api = (window as unknown as { novaos?: Bridge }).novaos;
    if (api === undefined) throw new Error('window.novaos vanished');
    return api.call('taskmanager', 'proc.kill', { pid: target });
  }, pid);
  expect(killed.ok).toBe(true);

  // The kernel's process:exited event makes the ai service stop the mic —
  // the browser's recording indicator goes off with it.
  await expect
    .poll(async () => (await aiState(page)).micOn, { timeout: 30_000, message: 'mic still on after the process was killed' })
    .toBe(false);
});
