// The wllama wrapper (llm.ts): load with progress, supersession, the previous
// engine's exit, generate streaming, abort → {aborted: true}, unload, and the
// dormant WebGPU fallback (docs/DECISIONS.md keeps DeepSeek out, so the retry
// branch only runs here under a stubbed navigator).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LlmEngine } from './llm';
import { findModel, sampling } from './models';
import type { ChatModel } from './models';

/** What the mocked Wllama instances record, shared with the vi.mock factory. */
const w = vi.hoisted(() => ({
  engines: [] as Array<{
    loaded: boolean;
    exited: boolean;
    exitThrows: boolean;
    lastOptions: Record<string, unknown> | undefined;
    lastUrl: string | undefined;
    /** The onData script for createChatCompletion, per instance. */
    chunks: Array<unknown>;
    abortOnSignal: boolean;
  }>,
  /** The next N loadModelFromUrl calls throw (the GPU-retry test needs 1). */
  failNextLoads: 0,
  /** Progress payload every load reports (total 0 exercises the filter). */
  progress: { loaded: 5, total: 10 } as { loaded: number; total: number },
  /** When true, loadModelFromUrl never resolves until the test releases it. */
  holdLoad: false,
  /** One resolver per parked (held) load, in creation order. */
  holds: [] as Array<() => void>,
  /** When true, createChatCompletion parks after the first chunk delivered. */
  holdGen: false,
  /** Resolver for the parked generation (set once holdGen parks it). */
  releaseGen: null as null | (() => void),
}));

vi.mock('../../vendor/wllama/index.js', () => ({
  Wllama: class MockWllama {
    loaded = false;
    exited = false;
    exitThrows = false;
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
      if (w.failNextLoads > 0) {
        w.failNextLoads -= 1;
        throw new Error('download failed');
      }
      const progress = options['progressCallback'] as ((p: { loaded: number; total: number }) => void) | undefined;
      progress?.(w.progress);
      if (w.holdLoad) {
        await new Promise<void>((resolve) => {
          w.holds.push(resolve);
        });
      }
      this.loaded = true;
    }

    async createChatCompletion(options: Record<string, unknown>): Promise<void> {
      const onData = options['onData'] as ((chunk: unknown) => void) | undefined;
      const signal = options['abortSignal'] as AbortSignal | undefined;
      let first = true;
      for (const chunk of this.chunks) {
        if (this.abortOnSignal && signal?.aborted) {
          const error = new Error('aborted');
          error.name = 'AbortError';
          throw error;
        }
        onData?.(chunk);
        // Park after the first chunk so a test can cancel() mid-stream. The
        // signal check above then fires on the next chunk.
        if (w.holdGen && first) {
          first = false;
          await new Promise<void>((resolve) => {
            w.releaseGen = resolve;
          });
        }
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
  w.failNextLoads = 0;
  w.progress = { loaded: 5, total: 10 };
  w.holdLoad = false;
  w.holds = [];
  w.holdGen = false;
  w.releaseGen = null;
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
    w.failNextLoads = 1;
    const engine = new LlmEngine();
    await expect(engine.load(model(), () => {})).rejects.toThrow('download failed');
    expect(engine.isLoaded).toBe(false);
    expect(engine.loadedModel).toBeNull();
  });

  it('drops progress when total <= 0 (upstream rule)', async () => {
    w.progress = { loaded: 0, total: 0 };
    const engine = new LlmEngine();
    const seen: number[] = [];
    await engine.load(model(), (p) => seen.push(p.total));
    expect(seen).toEqual([]);
  });

  it('exits the previous engine when a new model loads', async () => {
    const engine = new LlmEngine();
    await engine.load(model(), () => {});
    const first = lastEngine();
    await engine.load(model(), () => {});
    expect(first.exited).toBe(true);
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

  it('supersedes a held load quietly: the stale one frees only its own engine', async () => {
    w.holdLoad = true;
    const engine = new LlmEngine();
    const first = engine.load(model(), () => {});
    await vi.waitFor(() => expect(w.holds).toHaveLength(1));
    // The replacement must not hold, or the ordering below is ambiguous.
    w.holdLoad = false;
    const second = engine.load(model(), () => {});
    await second;
    // Now the stale download lands — after the replacement already loaded.
    w.holds[0]?.();
    await first;
    // The stale (first) engine was exited by the second load; the second —
    // the current engine — stays alive and loaded.
    expect(w.engines).toHaveLength(2);
    expect(w.engines[0]?.exited).toBe(true);
    expect(w.engines[1]?.exited).toBe(false);
    expect(engine.isLoaded).toBe(true);
  });

  it('a slow stale load finishing late does not exit the replacement engine', async () => {
    w.holdLoad = true;
    const engine = new LlmEngine();
    const first = engine.load(model(), () => {});
    await vi.waitFor(() => expect(w.holds).toHaveLength(1));
    w.holdLoad = false;
    const secondPromise = engine.load(model(), () => {});
    await secondPromise;
    w.holds[0]?.();
    await first;
    expect(w.engines[1]?.exited).toBe(false);
    expect(engine.isLoaded).toBe(true);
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
    await expect(engine.generate({ messages: [], settings: sampling(model()) })).rejects.toThrow('no model is loaded');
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
      settings: sampling(model()),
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
    w.holdGen = true;
    lastEngine().abortOnSignal = true;
    lastEngine().chunks = [
      { choices: [{ delta: { content: 'part' } }] },
      { choices: [{ delta: { content: 'ial' } }] },
    ];
    const promise = engine.generate({ messages: [], settings: sampling(model()) });
    // Wait until the mock parked after delivering the first chunk.
    await vi.waitFor(() => expect(w.releaseGen).not.toBeNull());
    engine.cancel();
    w.releaseGen?.();
    const result = await promise;
    expect(result.aborted).toBe(true);
    expect(result.content).toBe('part');
  });

  it('rethrows non-abort errors', async () => {
    const engine = await loadedEngine();
    lastEngine().chunks = [];
    const engineInstance = lastEngine();
    (engineInstance as { createChatCompletion?: unknown }).createChatCompletion = async () => {
      throw new Error('wasm blew up');
    };
    await expect(engine.generate({ messages: [], settings: sampling(model()) })).rejects.toThrow('wasm blew up');
  });
});

describe('unload', () => {
  it('exits the engine, clears state and aborts an in-flight generation', async () => {
    const engine = new LlmEngine();
    await engine.load(model(), () => {});
    const created = lastEngine();
    w.holdGen = true;
    created.abortOnSignal = true;
    created.chunks = [
      { choices: [{ delta: { content: 'x' } }] },
      { choices: [{ delta: { content: 'y' } }] },
    ];
    const promise = engine.generate({ messages: [], settings: sampling(model()) });
    await vi.waitFor(() => expect(w.releaseGen).not.toBeNull());
    // unload() cancels synchronously, then frees the engine.
    const unloaded = engine.unload();
    w.releaseGen?.();
    const result = await promise;
    await unloaded;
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
  // Replace the whole navigator global per test (its properties live on the
  // prototype, so spreading would drop them), then restore the original.
  const original = globalThis.navigator;

  function stubNavigator(overrides: { gpu?: unknown; userAgent?: string }): void {
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        hardwareConcurrency: 8,
        userAgent: overrides.userAgent ?? 'Chrome/130.0',
        gpu: overrides.gpu,
      } as unknown as Navigator,
      configurable: true,
      writable: true,
    });
  }

  afterEach(() => {
    Object.defineProperty(globalThis, 'navigator', {
      value: original,
      configurable: true,
      writable: true,
    });
  });

  it('stays at 0 layers without WebGPU', async () => {
    stubNavigator({ gpu: undefined });
    const engine = new LlmEngine();
    await engine.load(model({ gpu: true }), () => {});
    expect(lastEngine().lastOptions?.['n_gpu_layers']).toBe(0);
  });

  it('stays at 0 layers on Firefox (upstream guard)', async () => {
    stubNavigator({ gpu: {}, userAgent: 'Mozilla/5.0 (Windows) Firefox/130.0' });
    const engine = new LlmEngine();
    await engine.load(model({ gpu: true }), () => {});
    expect(lastEngine().lastOptions?.['n_gpu_layers']).toBe(0);
  });

  it('retries on CPU when a WebGPU load fails (the dormant branch)', async () => {
    stubNavigator({ gpu: {}, userAgent: 'Chrome/130.0' });
    w.failNextLoads = 1;
    const engine = new LlmEngine();
    await engine.load(model({ gpu: true }), () => {});
    // First attempt ran on GPU (999 layers) and failed; the retry is CPU.
    expect(w.engines).toHaveLength(2);
    expect(w.engines[0]?.lastOptions?.['n_gpu_layers']).toBe(999);
    expect(w.engines[0]?.exited).toBe(true);
    expect(lastEngine().lastOptions?.['n_gpu_layers']).toBe(0);
    expect(engine.isLoaded).toBe(true);
  });
});
