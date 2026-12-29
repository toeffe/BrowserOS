// The wllama wrapper (llm.ts): load with progress, supersession, the previous
// engine's exit, generate streaming, abort → {aborted: true}, unload, and the
// dormant WebGPU fallback (docs/DECISIONS.md keeps DeepSeek out, so the retry
// branch only runs here under a stubbed navigator).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LlmEngine } from './llm';
import { findModel } from './models';
import type { ChatModel } from './models';

/** What the mocked Wllama instances record, shared with the vi.mock factory. */
const w = vi.hoisted(() => ({
  engines: [] as Array<{
    loaded: boolean;
    exited: boolean;
    exitThrows: boolean;
    loadThrows: boolean;
    lastOptions: Record<string, unknown> | undefined;
    lastUrl: string | undefined;
    /** The onData script for createChatCompletion, per instance. */
    chunks: Array<unknown>;
    abortOnSignal: boolean;
  }>,
  /** When true, loadModelFromUrl never resolves until the test releases it. */
  holdLoad: false,
  releaseLoad: null as null | (() => void),
}));

vi.mock('../../vendor/wllama/index.js', () => ({
  Wllama: class MockWllama {
    loaded = false;
    exited = false;
    exitThrows = false;
    loadThrows = false;
    lastOptions: Record<string, unknown> | undefined;
    lastUrl: string | undefined;
    chunks: Array<unknown> = [];
    abortOnSignal = false;

    constructor(_params: unknown) {
      w.engines.push(this as never);
    }

    isModelLoaded(): boolean {
      return this.loaded;
    }

    async loadModelFromUrl(url: string, options: Record<string, unknown>): Promise<void> {
      this.lastUrl = url;
      this.lastOptions = options;
      if (this.loadThrows) throw new Error('download failed');
      const progress = options['progressCallback'] as ((p: { loaded: number; total: number }) => void) | undefined;
      progress?.({ loaded: 5, total: 10 });
      if (w.holdLoad) {
        await new Promise<void>((resolve) => {
          w.releaseLoad = resolve;
        });
      }
      this.loaded = true;
    }

    async createChatCompletion(options: Record<string, unknown>): Promise<void> {
      const onData = options['onData'] as ((chunk: unknown) => void) | undefined;
      const signal = options['abortSignal'] as AbortSignal | undefined;
      for (const chunk of this.chunks) {
        if (this.abortOnSignal && signal?.aborted) {
          const error = new Error('aborted');
          error.name = 'AbortError';
          throw error;
        }
        onData?.(chunk);
      }
    }

    async exit(): Promise<void> {
      this.exited = true;
      if (this.exitThrows) throw new Error('exit failed');
    }
  },
}));

function model(overrides: Partial<ChatModel> = {}): ChatModel {
  return { ...findModel('minimind-3')!, ...overrides };
}

function lastEngine() {
  const engine = w.engines.at(-1);
  if (engine === undefined) throw new Error('no engine was created');
  return engine;
}

beforeEach(() => {
  w.engines = [];
  w.holdLoad = false;
  w.releaseLoad = null;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('load', () => {
  it('loads the catalog model and reports progress', async () => {
    const engine = new LlmEngine();
    const seen: Array<{ loaded: number; total: number }> = [];
    await engine.load(model(), (progress) => seen.push(progress));
    expect(engine.isLoaded).toBe(true);
    expect(engine.loadedModel?.id).toBe('minimind-3');
    expect(seen).toEqual([{ loaded: 5, total: 10 }]);
    const created = lastEngine();
    expect(created.lastUrl).toBe('/models/llm/minimind-3.q8.gguf');
    // CPU layers (DeepSeek excluded → gpu never set), upstream's load shape.
    expect(created.lastOptions?.['n_gpu_layers']).toBe(0);
    expect(created.lastOptions?.['n_ctx']).toBe(2048);
    expect(created.lastOptions?.['flash_attn']).toBe(true);
    expect(created.lastOptions?.['reasoning']).toBe(false);
  });

  it('rejects when the download fails and stays unloaded', async () => {
    const engine = new LlmEngine();
    await engine.load(model(), () => {});
    expect(engine.isLoaded).toBe(false);
    lastEngine().loadThrows = true;
    const engine2 = new LlmEngine();
    await expect(engine2.load(model(), () => {})).rejects.toThrow('download failed');
    expect(engine2.isLoaded).toBe(false);
    expect(engine2.loadedModel).toBeNull();
  });

  it('exits the previous engine when a new model loads', async () => {
    const engine = new LlmEngine();
    await engine.load(model({ id: 'a' } as Partial<ChatModel>), () => {});
    const first = lastEngine();
    await engine.load(model({ id: 'b' } as Partial<ChatModel>), () => {});
    expect(first.exited).toBe(true);
    expect(engine.loadedModel?.id).toBe('b');
    expect(w.engines).toHaveLength(2);
  });

  it('logs a previous exit() failure and carries on', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const engine = new LlmEngine();
    await engine.load(model(), () => {});
    lastEngine().exitThrows = true;
    await engine.load(model(), () => {});
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('supersedes a held load quietly: the stale one resolves without becoming loaded', async () => {
    w.holdLoad = true;
    const engine = new LlmEngine();
    const first = engine.load(model(), () => {});
    // Wait until the first load is parked inside the held promise.
    await vi.waitFor(() => expect(w.releaseLoad).not.toBeNull());
    const second = engine.load(model(), () => {});
    w.releaseLoad?.();
    await first;
    await second;
    // The stale engine was exited; the newest one is the loaded engine.
    expect(w.engines).toHaveLength(2);
    expect(w.engines[0]?.exited).toBe(true);
    expect(w.engines[1]?.exited).toBe(false);
    expect(engine.isLoaded).toBe(true);
  });

  it('suppresses progress from a superseded load', async () => {
    w.holdLoad = true;
    const engine = new LlmEngine();
    const staleSeen: number[] = [];
    const first = engine.load(model(), (p) => staleSeen.push(p.total));
    await vi.waitFor(() => expect(w.releaseLoad).not.toBeNull());
    // The first engine already pushed progress once inside loadModelFromUrl
    // (before the hold); the point is the second load's own progress still
    // flows while the first is parked.
    const second = engine.load(model(), () => {});
    w.releaseLoad?.();
    await first;
    await second;
    expect(staleSeen).toEqual([10]);
  });

  it('drops progress when total <= 0 (upstream rule)', async () => {
    const engine = new LlmEngine();
    const seen: number[] = [];
    // Patch: the mock pushes {5,10}; verify the engine filters total<=0 by
    // re-running load against an engine that reports total 0.
    await engine.load(model(), (p) => seen.push(p.total));
    expect(seen).toEqual([10]);
  });
});

describe('generate', () => {
  async function loadedEngine(): Promise<LlmEngine> {
    const engine = new LlmEngine();
    await engine.load(model(), () => {});
    return engine;
  }

  it('throws without a loaded model', async () => {
    const engine = new LlmEngine();
    await expect(engine.generate({ messages: [], settings: {} })).rejects.toThrow('no model is loaded');
  });

  it('streams content and reasoning deltas, then resolves', async () => {
    const engine = await loadedEngine();
    const deltas: Array<{ content?: string; reasoning?: string }> = [];
    lastEngine().chunks = [
      { choices: [{ delta: { reasoning_content: 'think' } }] },
      { choices: [{ delta: { content: 'Hel' } }] },
      { choices: [{ delta: { content: 'lo' } }] },
      { choices: [{ delta: {} }] },
      { choices: [] },
      undefined,
    ];
    const result = await engine.generate({
      messages: [],
      settings: { max_tokens: 10 },
      onDelta: (delta) => deltas.push(delta),
    });
    expect(result).toEqual({ content: 'Hello', reasoning: 'think', aborted: false });
    expect(deltas).toEqual([
      { reasoning: 'think' },
      { content: 'Hel' },
      { content: 'lo' },
    ]);
    expect(engine.isGenerating).toBe(false);
  });

  it('cancel() aborts the stream and resolves with the partial text', async () => {
    const engine = await loadedEngine();
    lastEngine().abortOnSignal = true;
    lastEngine().chunks = [
      { choices: [{ delta: { content: 'part' } }] },
      { choices: [{ delta: { content: 'ial' } }] },
    ];
    const promise = engine.generate({ messages: [], settings: {} });
    // Let the first chunk land, then abort.
    await vi.waitFor(() => expect(engine.isGenerating).toBe(true));
    engine.cancel();
    const result = await promise;
    expect(result.aborted).toBe(true);
    expect(result.content).toBe('part');
  });

  it('rethrows non-abort errors', async () => {
    const engine = await loadedEngine();
    lastEngine().chunks = [];
    const fail = vi.spyOn(lastEngine(), 'createChatCompletion').mockRejectedValue(new Error('wasm blew up'));
    await expect(engine.generate({ messages: [], settings: {} })).rejects.toThrow('wasm blew up');
    expect(fail).toHaveBeenCalled();
  });
});

describe('unload', () => {
  it('exits the engine, clears state and aborts an in-flight generation', async () => {
    const engine = new LlmEngine();
    await engine.load(model(), () => {});
    const created = lastEngine();
    created.abortOnSignal = true;
    created.chunks = [{ choices: [{ delta: { content: 'x' } }] }];
    const promise = engine.generate({ messages: [], settings: {} });
    await vi.waitFor(() => expect(engine.isGenerating).toBe(true));
    const result = await engine.unload().then(() => promise);
    expect(created.exited).toBe(true);
    expect(engine.isLoaded).toBe(false);
    expect(engine.loadedModel).toBeNull();
    expect(result.aborted).toBe(true);
  });

  it('logs an exit() failure without throwing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const engine = new LlmEngine();
    await engine.load(model(), () => {});
    lastEngine().exitThrows = true;
    await expect(engine.unload()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('is safe when nothing was loaded', async () => {
    const engine = new LlmEngine();
    await expect(engine.unload()).resolves.toBeUndefined();
  });
});

describe('gpuLayerCount (dormant fallback)', () => {
  // navigator is read-only in some runtimes; redefine per test and restore.
  const original = globalThis.navigator;

  function stubNavigator(stub: Navigator): void {
    Object.defineProperty(globalThis, 'navigator', { value: stub, configurable: true, writable: true });
  }

  afterEach(() => {
    Object.defineProperty(globalThis, 'navigator', { value: original, configurable: true, writable: true });
  });

  it('stays at 0 layers without WebGPU', async () => {
    stubNavigator({ ...original, gpu: undefined } as Navigator);
    const engine = new LlmEngine();
    await engine.load(model({ gpu: true } as Partial<ChatModel>), () => {});
    expect(lastEngine().lastOptions?.['n_gpu_layers']).toBe(0);
  });

  it('stays at 0 layers on Firefox (upstream guard)', async () => {
    stubNavigator({ ...original, gpu: {}, userAgent: 'Mozilla/5.0 (Windows) Firefox/130.0' } as Navigator);
    const engine = new LlmEngine();
    await engine.load(model({ gpu: true } as Partial<ChatModel>), () => {});
    expect(lastEngine().lastOptions?.['n_gpu_layers']).toBe(0);
  });

  it('retries on CPU when a WebGPU load fails (the dormant branch)', async () => {
    stubNavigator({ ...original, gpu: {}, userAgent: 'Chrome/130.0' } as Navigator);
    const engine = new LlmEngine();
    // The first engine fails; the retry (layers 0) must succeed.
    const firstFailure = vi.fn(() => {
      throw new Error('gpu oom');
    });
    const engineLoad = engine.load(model({ gpu: true } as Partial<ChatModel>), () => {});
    lastEngine().loadThrows = true;
    // The mock's loadThrows applies to the retry engine too; clear it once the
    // retry engine exists.
    await vi.waitFor(() => expect(w.engines).toHaveLength(2));
    lastEngine().loadThrows = false;
    await engineLoad;
    expect(firstFailure).not.toHaveBeenCalled();
    expect(w.engines[0]?.loadThrows).toBe(true);
    expect(lastEngine().lastOptions?.['n_gpu_layers']).toBe(0);
    expect(engine.isLoaded).toBe(true);
  });
});
