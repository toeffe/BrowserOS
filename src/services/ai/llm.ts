// The wllama wrapper for the ai service, ported from the upstream LLM app's
// boot()/send() (app.js:873–1085) with the DOM code dropped. One engine on
// the main thread holds at most one loaded model; generation streams
// deltas through a callback, and a cancelled run resolves with whatever was
// generated so far (the service turns that into `gen.done {aborted}`).
//
// The WebGPU→CPU fallback stays exactly as upstream wrote it but dormant:
// docs/DECISIONS.md excludes DeepSeek (the only `gpu: true` model), so
// gpuLayerCount() always returns 0 for our catalog and the retry branch
// never runs. Do not "fix" that — the plan says keep it dormant.

import { Wllama, type ChatMessage, type LoadModelParams } from '../../vendor/wllama/index.js';
import type { ChatModel, SamplingSettings } from './models';

/** Absolute path to the vendored wasm bundle (served from public/vendor/). */
const WASM_URL = '/vendor/wllama.wasm';

/** One streamed delta; both fields are optional and only present when non-empty. */
export interface GenerationDelta {
  content?: string;
  reasoning?: string;
}

/** What a finished generation produced. `aborted` runs carry the partial text. */
export interface GenerationResult {
  content: string;
  reasoning: string;
  aborted: boolean;
}

export interface GenerateOptions {
  messages: ChatMessage[];
  settings: SamplingSettings;
  /** Called per streamed delta (reasoning and content as they arrive). */
  onDelta?: (delta: GenerationDelta) => void;
}

/**
 * Firefox in the wllama runtime polls WebGPU about every 100 ms, which is
 * slower than the CPU — upstream's guard, kept verbatim.
 */
function gpuLayerCount(model: ChatModel): number {
  if (!model.gpu || navigator.gpu === undefined) return 0;
  if (/Firefox\//.test(navigator.userAgent)) return 0;
  return 999;
}

export class LlmEngine {
  private engine: Wllama | null = null;
  private loaded: ChatModel | null = null;
  private controller: AbortController | null = null;
  /** Bumped by every load/unload so stale loads and progress die quietly. */
  private runId = 0;

  /** True while a model is loaded and ready to generate. */
  get isLoaded(): boolean {
    return this.engine !== null && this.engine.isModelLoaded();
  }

  /** True while a generation is in flight. */
  get isGenerating(): boolean {
    return this.controller !== null;
  }

  /** The catalog entry of the loaded model, if any. */
  get loadedModel(): ChatModel | null {
    return this.loaded;
  }

  /**
   * Load (download or read from cache) a GGUF and initialise the engine,
   * following upstream's boot(): the previous engine is exited first, load
   * progress flows into `onProgress`, and a WebGPU failure retries on CPU
   * (dormant — see gpuLayerCount). Throws on failure; the caller pushes
   * `load.error`. A newer load() supersedes this one quietly.
   */
  async load(model: ChatModel, onProgress: (progress: { loaded: number; total: number }) => void): Promise<void> {
    const myLoad = ++this.runId;
    const previous = this.engine;
    this.engine = null;
    this.loaded = null;
    // A load kills any generation still running on the old engine.
    this.cancel();
    if (previous !== null) {
      try {
        await previous.exit();
      } catch (error) {
        console.warn(error);
      }
    }
    if (myLoad !== this.runId) return;
    const layers = gpuLayerCount(model);
    const engine = new Wllama({ default: WASM_URL });
    this.engine = engine;
    const loadOptions = (nGpu: number): LoadModelParams => ({
      n_ctx: model.nCtx,
      n_batch: 512,
      n_ubatch: 512,
      n_parallel: 1,
      n_gpu_layers: nGpu,
      n_threads: navigator.hardwareConcurrency || 4,
      flash_attn: true,
      reasoning: false,
      progressCallback: ({ loaded, total }) => {
        if (myLoad !== this.runId || total <= 0) return;
        onProgress({ loaded, total });
      },
    });
    try {
      await engine.loadModelFromUrl(model.url, loadOptions(layers));
    } catch (gpuErr) {
      // Dormant fallback: no catalog model sets gpu, so layers is always 0
      // and this branch never runs. Kept per docs/INTEGRATION_PLAN.md §3.
      if (layers === 0 || myLoad !== this.runId) throw gpuErr;
      try {
        await engine.exit();
      } catch (error) {
        console.warn(error);
      }
      if (myLoad !== this.runId) return;
      const retry = new Wllama({ default: WASM_URL });
      this.engine = retry;
      await retry.loadModelFromUrl(model.url, loadOptions(0));
    }
    // Superseded mid-load (or by unload): free the engine and stop.
    if (myLoad !== this.runId) {
      const stale = this.engine;
      this.engine = null;
      try {
        await stale?.exit();
      } catch (error) {
        console.warn(error);
      }
      return;
    }
    this.loaded = model;
  }

  /**
   * Run one chat completion, streaming deltas. Resolves when the completion
   * finishes; an aborted run resolves with `{ aborted: true }` and the text
   * generated so far (upstream keeps the partial reply too). Any other
   * failure throws.
   */
  async generate(options: GenerateOptions): Promise<GenerationResult> {
    const engine = this.engine;
    if (engine === null || !engine.isModelLoaded()) throw new Error('no model is loaded');
    const controller = new AbortController();
    this.controller = controller;
    let content = '';
    let reasoning = '';
    try {
      const result = await engine.createChatCompletion({
        messages: options.messages,
        stream: true,
        abortSignal: controller.signal,
        cache_prompt: true,
        ...options.settings,
        onData: (chunk) => {
          // Chunks from a replaced/cancelled run are dropped.
          if (this.controller !== controller) return;
          const delta = chunk?.choices?.[0]?.delta;
          if (!delta) return;
          const piece: GenerationDelta = {};
          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
            piece.reasoning = delta.reasoning_content;
            reasoning += delta.reasoning_content;
          }
          if (typeof delta.content === 'string' && delta.content !== '') {
            piece.content = delta.content;
            content += delta.content;
          }
          if (piece.content !== undefined || piece.reasoning !== undefined) options.onDelta?.(piece);
        },
      });
      // Fallback path: some completions resolve with the whole message
      // instead of streaming deltas. Upstream's send() takes it the same way.
      const message = result?.choices?.[0]?.message;
      if (content === '' && reasoning === '' && message !== undefined) {
        if (typeof message.reasoning_content === 'string') reasoning = message.reasoning_content;
        if (typeof message.content === 'string') content = message.content;
        if (reasoning !== '' || content !== '') options.onDelta?.({ content, reasoning });
      }
      return { content, reasoning, aborted: false };
    } catch (error) {
      // wllama rejects an aborted signal with an error named 'AbortError'.
      if (error instanceof Error && error.name === 'AbortError') {
        return { content, reasoning, aborted: true };
      }
      throw error;
    } finally {
      this.controller = null;
    }
  }

  /** Abort the in-flight generation, if any. The call resolves as aborted. */
  cancel(): void {
    this.controller?.abort();
  }

  /**
   * Unload the model and free its memory. Any in-flight generation is
   * aborted first; exit() failures are logged, never thrown (the model is
   * gone either way).
   */
  async unload(): Promise<void> {
    const myRun = ++this.runId;
    this.cancel();
    const engine = this.engine;
    this.engine = null;
    this.loaded = null;
    if (engine !== null) {
      try {
        await engine.exit();
      } catch (error) {
        console.warn(error);
      }
    }
    // A load racing with this unload must not resurrect the engine.
    void myRun;
  }
}
