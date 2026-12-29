// The ai service (service.ts): syscall validation, the one-generation rule,
// push wiring on the 'ai' topic, load supersession, speech/mic forwarding,
// hush, and the process-exit cleanup (plan §3). The engines are mocked; the
// EventBus is real, so every assertion is about what the service pushes.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../../kernel/bus';
import type { AppManifest } from '../../kernel/syscalls';
import type { CallContext } from '../../kernel/services';

/** Recorder shared between the test body and the vi.mock factories. */
const r = vi.hoisted(() => ({
  // LlmEngine mock state.
  llmLoaded: false,
  /** The full ChatModel the mock reports as loaded (null when none). */
  llmModel: null as unknown,
  llmGenerating: false,
  llmCancels: 0,
  llmUnloads: 0,
  llmLoadCalls: [] as Array<{ modelId: string; onProgress: (p: { loaded: number; total: number }) => void }>,
  llmGenCalls: [] as Array<{
    messages: Array<{ role: string; content: string }>;
    settings: Record<string, unknown>;
    onDelta: (d: { content?: string; reasoning?: string }) => void;
  }>,
  loadThrows: false,
  holdLoad: false,
  releaseLoad: null as null | (() => void),
  genDeltas: [] as string[],
  genResult: { content: 'Hello', reasoning: '', aborted: false } as {
    content: string;
    reasoning: string;
    aborted: boolean;
  },
  genThrows: false,
  holdGen: false,
  releaseGen: null as null | (() => void),
  // SpeechController mock state.
  speaking: false,
  busy: false,
  speakCalls: [] as Array<{ text: string; options: Record<string, unknown> }>,
  speakThrows: false,
  speechStops: 0,
  // mic module mock state.
  micOnValue: false,
  micStarts: 0,
  micStops: 0,
  micCallbacks: null as null | Record<string, unknown>,
  micStartThrows: false,
}));

vi.mock('./llm', () => ({
  LlmEngine: class MockLlm {
    get isLoaded(): boolean {
      return r.llmLoaded;
    }
    get loadedModel(): unknown {
      return r.llmModel;
    }
    get isGenerating(): boolean {
      return r.llmGenerating;
    }
    async load(model: { id: string }, onProgress: (p: { loaded: number; total: number }) => void): Promise<void> {
      r.llmLoadCalls.push({ modelId: model.id, onProgress });
      if (r.holdLoad) {
        await new Promise<void>((resolve) => {
          r.releaseLoad = resolve;
        });
      }
      if (r.loadThrows) throw new Error('download failed');
      r.llmLoaded = true;
      r.llmModel = model;
      onProgress({ loaded: 5, total: 10 });
    }
    async generate(options: {
      messages: Array<{ role: string; content: string }>;
      settings: Record<string, unknown>;
      onDelta?: (d: { content?: string; reasoning?: string }) => void;
    }): Promise<{ content: string; reasoning: string; aborted: boolean }> {
      r.llmGenerating = true;
      r.llmGenCalls.push({
        messages: options.messages,
        settings: options.settings,
        onDelta: options.onDelta ?? (() => {}),
      });
      if (r.holdGen) {
        await new Promise<void>((resolve) => {
          r.releaseGen = resolve;
        });
      }
      if (r.genThrows) {
        r.llmGenerating = false;
        throw new Error('wasm blew up');
      }
      r.llmGenerating = false;
      for (const delta of r.genDeltas) options.onDelta?.({ content: delta });
      return { ...r.genResult };
    }
    cancel(): void {
      r.llmCancels += 1;
      // A cancelled run resolves as aborted, like the real engine.
      if (r.holdGen) {
        r.llmGenerating = false;
        r.releaseGen?.();
        r.releaseGen = null;
      }
    }
    async unload(): Promise<void> {
      r.llmUnloads += 1;
      r.llmLoaded = false;
      r.llmModel = null;
    }
  },
}));

vi.mock('./tts', () => ({
  SpeechController: class MockSpeech {
    isSpeaking(): boolean {
      return r.speaking;
    }
    isBusy(): boolean {
      return r.busy;
    }
    async speak(text: string, options: Record<string, unknown> = {}): Promise<void> {
      r.speakCalls.push({ text, options });
      if (r.speakThrows) throw new Error('voice failed');
    }
    stop(): void {
      r.speechStops += 1;
    }
  },
}));

vi.mock('./mic', () => ({
  micOn: () => r.micOnValue,
  startMic: async (callbacks: Record<string, unknown>): Promise<unknown> => {
    r.micStarts += 1;
    r.micCallbacks = callbacks;
    r.micOnValue = true;
    if (r.micStartThrows) throw new Error('no microphone found');
    return {} as unknown;
  },
  stopMic: async (): Promise<void> => {
    r.micStops += 1;
    r.micOnValue = false;
  },
}));

const { AiService } = await import('./service');
import type { AiPush } from './service';
import { findModel } from './models';

const MANIFEST: AppManifest = {
  id: 'ai-test',
  name: 'AI Test',
  icon: '',
  description: '',
  keywords: [],
  permissions: ['ai.llm', 'ai.speech', 'ai.mic'],
};
const CTX: CallContext = { pid: 7, manifest: MANIFEST };

function makeService(): {
  bus: EventBus;
  pushes: AiPush[];
  service: InstanceType<typeof AiService>;
} {
  const bus = new EventBus();
  const pushes: AiPush[] = [];
  bus.subscribe('ai:push', ({ payload }) => {
    pushes.push(payload as AiPush);
  });
  const service = new AiService({ bus });
  return { bus, pushes, service };
}

beforeEach(() => {
  r.llmLoaded = false;
  r.llmModel = null;
  r.llmGenerating = false;
  r.llmCancels = 0;
  r.llmUnloads = 0;
  r.llmLoadCalls = [];
  r.llmGenCalls = [];
  r.loadThrows = false;
  r.holdLoad = false;
  r.releaseLoad = null;
  r.genDeltas = [];
  r.genResult = { content: 'Hello', reasoning: '', aborted: false };
  r.genThrows = false;
  r.holdGen = false;
  r.releaseGen = null;
  r.speaking = false;
  r.busy = false;
  r.speakCalls = [];
  r.speakThrows = false;
  r.speechStops = 0;
  r.micOnValue = false;
  r.micStarts = 0;
  r.micStops = 0;
  r.micCallbacks = null;
  r.micStartThrows = false;
});

describe('routing', () => {
  it('needs a caller context to push results to', async () => {
    const { service } = makeService();
    await expect(service.handle('ai.load', { modelId: 'minimind-3' })).rejects.toMatchObject({
      code: 'EIO',
    });
  });

  it('rejects unknown methods', async () => {
    const { service } = makeService();
    await expect(service.handle('ai.nope', {}, CTX)).rejects.toMatchObject({ code: 'EINVAL' });
  });
});

describe('ai.load', () => {
  it('rejects an unknown model id', async () => {
    const { service } = makeService();
    await expect(service.handle('ai.load', { modelId: 'gpt-9' }, CTX)).rejects.toMatchObject({
      code: 'EINVAL',
    });
  });

  it('resolves at once, then streams progress and ready', async () => {
    const { service, pushes } = makeService();
    const result = await service.handle('ai.load', { modelId: 'minimind-3' }, CTX);
    expect(result).toEqual({ ok: true });
    await vi.waitFor(() => expect(pushes.map((p) => p.event)).toEqual(['load.progress', 'load.ready']));
    expect(pushes[0]).toMatchObject({ event: 'load.progress', modelId: 'minimind-3', loaded: 5, total: 10 });
    expect(pushes[1]).toMatchObject({ event: 'load.ready', modelId: 'minimind-3' });
    expect(r.llmLoadCalls[0]?.modelId).toBe('minimind-3');
  });

  it('reports load failures', async () => {
    const { service, pushes } = makeService();
    r.loadThrows = true;
    await service.handle('ai.load', { modelId: 'minimind-3' }, CTX);
    await vi.waitFor(() => expect(pushes.some((p) => p.event === 'load.error')).toBe(true));
    expect(pushes.at(-1)).toMatchObject({ event: 'load.error', message: 'download failed' });
  });

  it('keeps a superseded load quiet', async () => {
    const { service, pushes } = makeService();
    r.holdLoad = true;
    await service.handle('ai.load', { modelId: 'minimind-3' }, CTX);
    await vi.waitFor(() => expect(r.releaseLoad).not.toBeNull());
    // The replacement loads and reports while the first is parked.
    r.holdLoad = false;
    await service.handle('ai.load', { modelId: 'minimind-3' }, CTX);
    await vi.waitFor(() => expect(pushes.some((p) => p.event === 'load.ready')).toBe(true));
    const readyCount = pushes.filter((p) => p.event === 'load.ready').length;
    // Now the stale load lands: it must not report anything.
    r.releaseLoad?.();
    await vi.waitFor(() => expect(r.llmLoaded).toBe(true));
    expect(pushes.filter((p) => p.event === 'load.ready')).toHaveLength(readyCount);
  });
});

describe('ai.generate', () => {
  async function loaded(): Promise<ReturnType<typeof makeService>> {
    const made = makeService();
    r.llmLoaded = true;
    r.llmModel = findModel('minimind-3');
    return made;
  }

  it('requires a jobId', async () => {
    const { service } = await loaded();
    await expect(
      service.handle('ai.generate', { messages: [{ role: 'user', content: 'hi' }] }, CTX),
    ).rejects.toMatchObject({ code: 'EINVAL' });
  });

  it('validates the messages array', async () => {
    const { service } = await loaded();
    const base = { jobId: 'j1' };
    await expect(service.handle('ai.generate', { ...base, messages: [] }, CTX)).rejects.toMatchObject({
      code: 'EINVAL',
    });
    await expect(
      service.handle('ai.generate', { ...base, messages: ['nope'] }, CTX),
    ).rejects.toMatchObject({ code: 'EINVAL' });
    await expect(
      service.handle('ai.generate', { ...base, messages: [{ role: 'tool', content: 'x' }] }, CTX),
    ).rejects.toMatchObject({ code: 'EINVAL' });
    await expect(
      service.handle('ai.generate', { ...base, messages: [{ role: 'user', content: 5 }] }, CTX),
    ).rejects.toMatchObject({ code: 'EINVAL' });
  });

  it('requires a loaded model', async () => {
    const { service } = makeService();
    await expect(
      service.handle('ai.generate', { jobId: 'j1', messages: [{ role: 'user', content: 'hi' }] }, CTX),
    ).rejects.toMatchObject({ code: 'EINVAL' });
  });

  it('refuses a second generation while one runs (EBUSY)', async () => {
    const { service } = await loaded();
    r.holdGen = true;
    const first = service.handle(
      'ai.generate',
      { jobId: 'j1', messages: [{ role: 'user', content: 'hi' }] },
      CTX,
    );
    await vi.waitFor(() => expect(r.releaseGen).not.toBeNull());
    await expect(
      service.handle('ai.generate', { jobId: 'j2', messages: [{ role: 'user', content: 'hi' }] }, CTX),
    ).rejects.toMatchObject({ code: 'EBUSY' });
    r.releaseGen?.();
    await first;
  });

  it('streams deltas, then gen.done with the content', async () => {
    const { service, pushes } = await loaded();
    r.genDeltas = ['Hel', 'lo'];
    const result = await service.handle(
      'ai.generate',
      { jobId: 'j1', messages: [{ role: 'user', content: 'hi' }] },
      CTX,
    );
    expect(result).toEqual({ ok: true });
    await vi.waitFor(() => expect(pushes.at(-1)?.event).toBe('gen.done'));
    expect(pushes).toEqual([
      { event: 'gen.delta', jobId: 'j1', content: 'Hel' },
      { event: 'gen.delta', jobId: 'j1', content: 'lo' },
      { event: 'gen.done', jobId: 'j1', content: 'Hello', reasoning: '', aborted: false },
    ]);
  });

  it('fits the conversation to the model and passes sampling params', async () => {
    const { service } = await loaded();
    await service.handle(
      'ai.generate',
      {
        jobId: 'j1',
        messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }],
        params: { maxTokens: 100, temperature: 0.3, thinking: true },
      },
      CTX,
    );
    await vi.waitFor(() => expect(r.llmGenCalls).toHaveLength(1));
    const call = r.llmGenCalls[0];
    expect(call?.messages).toEqual([
      { role: 'system', content: 's' },
      { role: 'user', content: 'hi' },
    ]);
    expect(call?.settings).toMatchObject({ max_tokens: 100, temperature: 0.3 });
  });

  it('reports generation errors and frees the engine for the next job', async () => {
    const { service, pushes } = await loaded();
    r.genThrows = true;
    await service.handle('ai.generate', { jobId: 'j1', messages: [{ role: 'user', content: 'hi' }] }, CTX);
    await vi.waitFor(() => expect(pushes.at(-1)).toMatchObject({ event: 'gen.error', jobId: 'j1' }));
    expect(r.llmGenerating).toBe(false);
    // The engine is free again.
    r.genThrows = false;
    await service.handle('ai.generate', { jobId: 'j2', messages: [{ role: 'user', content: 'hi' }] }, CTX);
    await vi.waitFor(() => expect(pushes.at(-1)?.event).toBe('gen.done'));
  });

  it('drops the output of a job the process has left', async () => {
    const { bus, service, pushes } = await loaded();
    r.holdGen = true;
    const first = service.handle(
      'ai.generate',
      { jobId: 'j1', messages: [{ role: 'user', content: 'hi' }] },
      CTX,
    );
    await vi.waitFor(() => expect(r.releaseGen).not.toBeNull());
    bus.emit('process:exited', { pid: 7, owner: 'ai-test' });
    await first;
    // The run was cancelled and the job dropped: nothing more is pushed.
    const before = pushes.length;
    await vi.waitFor(() => expect(r.llmGenerating).toBe(false));
    expect(pushes).toHaveLength(before);
    expect(pushes.some((p) => p.event === 'gen.done' || p.event === 'gen.error')).toBe(false);
  });
});

describe('ai.cancel', () => {
  it('cancels the in-flight job, ignores stale ids', async () => {
    const { service } = await loaded2();
    r.holdGen = true;
    const first = service.handle(
      'ai.generate',
      { jobId: 'j1', messages: [{ role: 'user', content: 'hi' }] },
      CTX,
    );
    await vi.waitFor(() => expect(r.releaseGen).not.toBeNull());
    expect(await service.handle('ai.cancel', { jobId: 'stale' }, CTX)).toEqual({ ok: true });
    expect(r.llmCancels).toBe(0);
    expect(await service.handle('ai.cancel', { jobId: 'j1' }, CTX)).toEqual({ ok: true });
    expect(r.llmCancels).toBe(1);
    await first;
  });
});

async function loaded2(): Promise<ReturnType<typeof makeService>> {
  const made = makeService();
  r.llmLoaded = true;
  r.llmModel = findModel('minimind-3');
  return made;
}

describe('ai.speak', () => {
  it('requires non-empty text', async () => {
    const { service } = makeService();
    await expect(service.handle('ai.speak', { text: '   ' }, CTX)).rejects.toMatchObject({ code: 'EINVAL' });
  });

  it('announces start and end around the synthesis', async () => {
    const { service, pushes } = makeService();
    await service.handle('ai.speak', { text: 'Hello', voice: 'nova' }, CTX);
    await vi.waitFor(() => expect(r.speakCalls).toHaveLength(1));
    expect(r.speakCalls[0]).toEqual({ text: 'Hello', options: { voice: 'nova' } });
    await vi.waitFor(() =>
      expect(pushes.map((p) => p.event)).toEqual(['speech.start', 'speech.end']),
    );
  });

  it('reports speech errors', async () => {
    const { service, pushes } = makeService();
    r.speakThrows = true;
    await service.handle('ai.speak', { text: 'Hello' }, CTX);
    await vi.waitFor(() => expect(pushes.at(-1)).toMatchObject({ event: 'speech.error', message: 'voice failed' }));
  });
});

describe('ai.hush', () => {
  it('aborts generation and speech but leaves the mic alone', async () => {
    const { service } = makeService();
    r.micOnValue = true;
    expect(await service.handle('ai.hush', {}, CTX)).toEqual({ ok: true });
    expect(r.llmCancels).toBe(1);
    expect(r.speechStops).toBe(1);
    expect(r.micStops).toBe(0);
  });
});

describe('ai.listen', () => {
  it('requires a boolean on', async () => {
    const { service } = makeService();
    await expect(service.handle('ai.listen', { on: 'yes' }, CTX)).rejects.toMatchObject({ code: 'EINVAL' });
  });

  it('stops the mic when off', async () => {
    const { service } = makeService();
    expect(await service.handle('ai.listen', { on: false }, CTX)).toEqual({ ok: true });
    expect(r.micStops).toBe(1);
  });

  it('starts the mic and forwards the callbacks', async () => {
    const { service, pushes } = makeService();
    expect(await service.handle('ai.listen', { on: true, deviceId: 'dev1' }, CTX)).toEqual({ ok: true });
    expect(r.micStarts).toBe(1);
    const cb = r.micCallbacks as unknown as {
      deviceId?: string;
      onText: (t: string) => void;
      onHush: () => void;
      onState: (s: string) => void;
      onLevel: (l: number) => void;
      isBusy: () => boolean;
      isSpeaking: () => boolean;
    };
    expect(cb.deviceId).toBe('dev1');
    cb.onText('hello there');
    expect(pushes.at(-1)).toMatchObject({ event: 'asr.text', text: 'hello there' });
    cb.onState('listening');
    expect(pushes.at(-1)).toMatchObject({ event: 'asr.state', state: 'listening' });
    // Levels are throttled to one push per 100 ms and scaled x4 (capped at 1).
    cb.onLevel(0.2);
    cb.onLevel(0.2);
    expect(pushes.at(-1)).toMatchObject({ event: 'asr.level', level: 0.8 });
    expect(pushes.filter((p) => p.event === 'asr.level')).toHaveLength(1);
    // A hush word aborts generation + speech and reports asr.hush.
    cb.onHush();
    expect(r.llmCancels).toBe(1);
    expect(r.speechStops).toBe(1);
    expect(pushes.at(-1)).toMatchObject({ event: 'asr.hush' });
    // Gating reflects the live engine state (a loaded model, idle engine →
    // not busy; a running generation → busy).
    r.llmLoaded = true;
    expect(cb.isBusy()).toBe(false);
    expect(cb.isSpeaking()).toBe(false);
    r.llmGenerating = true;
    expect(cb.isBusy()).toBe(true);
    expect(cb.isSpeaking()).toBe(true);
    r.llmGenerating = false;
    expect(cb.isBusy()).toBe(false);
  });

  it('reports microphone start failures', async () => {
    const { service, pushes } = makeService();
    r.micStartThrows = true;
    await service.handle('ai.listen', { on: true }, CTX);
    await vi.waitFor(() =>
      expect(pushes.at(-1)).toMatchObject({
        event: 'asr.state',
        state: 'Could not start the microphone: no microphone found',
      }),
    );
  });
});

describe('process:exited cleanup', () => {
  it('aborts, stops speech, releases the mic and unloads', async () => {
    // The service stays alive through the bus handler closure; we only need
    // the bus to emit.
    const { bus } = makeService();
    r.llmLoaded = true;
    r.llmModel = findModel('minimind-3');
    r.micOnValue = true;
    bus.emit('process:exited', { pid: 7, owner: 'ai-test' });
    await vi.waitFor(() => expect(r.llmUnloads).toBe(1));
    expect(r.llmCancels).toBe(1);
    expect(r.speechStops).toBe(1);
    expect(r.micStops).toBe(1);
  });
});

describe('state', () => {
  it('reflects the live engine state', () => {
    const { service } = makeService();
    expect(service.state()).toEqual({
      modelLoaded: false,
      loadedModelId: null,
      generating: false,
      speaking: false,
      micOn: false,
    });
    r.llmLoaded = true;
    r.llmModel = findModel('minimind-3');
    r.llmGenerating = true;
    r.busy = true;
    r.micOnValue = true;
    expect(service.state()).toEqual({
      modelLoaded: true,
      loadedModelId: 'minimind-3',
      generating: true,
      speaking: true,
      micOn: true,
    });
  });
});
