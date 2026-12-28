// Hand-written declarations for the vendored Wllama bundle
// (src/vendor/wllama/index.js, pinned per docs/DECISIONS.md).
//
// The bundle itself is invisible to tsc (no allowJs in tsconfig.json);
// TypeScript resolves `./index.js` imports to this file. Only the surface
// NovaOS actually uses is declared — do not widen it beyond that without a
// reason (docs/INTEGRATION_PLAN.md §2.4).

/** A chat message in the OpenAI-compatible shape wllama's chat template consumes. */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** One streamed delta chunk of a chat completion. */
export interface ChatCompletionChunk {
  choices?: Array<{
    /** Incremental text for this chunk (streaming only). */
    delta?: { content?: string; reasoning_content?: string };
  }>;
}

/**
 * The final object of a chat completion. Only reachable on the non-streaming
 * path; with `stream` + `onData` the call resolves with `void` (wllama 4.x),
 * so NovaOS never reads this — it is kept for the declaration's completeness.
 */
export interface ChatCompletionResult {
  choices?: Array<{
    /** The complete message (non-streaming). */
    message?: { content?: string; reasoning_content?: string };
    delta?: { content?: string; reasoning_content?: string };
  }>;
}

/** Options for createChatCompletion; sampling fields pass through to llama.cpp. */
export interface ChatCompletionOptions {
  messages: ChatMessage[];
  stream?: boolean;
  /** Called per streamed chunk when `stream` is set. */
  onData?: (chunk: ChatCompletionChunk | undefined) => void;
  /** Aborting this signal rejects the call with an error named 'AbortError'. */
  abortSignal?: AbortSignal;
  cache_prompt?: boolean;
  max_tokens?: number;
  temperature?: number;
  top_k?: number;
  top_p?: number;
  repeat_penalty?: number;
  chat_template_kwargs?: Record<string, unknown>;
}

/** Parameters for loadModelFromUrl / loadModel. */
export interface LoadModelParams {
  n_ctx?: number;
  n_batch?: number;
  n_ubatch?: number;
  n_parallel?: number;
  /** 0 forces CPU-only; higher values offload more layers to WebGPU. */
  n_gpu_layers?: number;
  n_threads?: number;
  flash_attn?: boolean;
  /** Wllama 3.13 accepts this at load time (see the bundle's loadModel params). */
  reasoning?: boolean;
  useCache?: boolean;
  /** Called during download/initialisation with byte counts. */
  progressCallback?: (progress: { loaded: number; total: number }) => void;
}

/**
 * Path configuration for the wasm runtime. `default` must point at the
 * directory serving the wllama wasm bundle (we serve public/vendor/).
 */
export interface WllamaPathConfig {
  default: string;
}

/**
 * The Wllama engine. One instance holds at most one loaded model; `exit()`
 * unloads it and is safe to call even when nothing is loaded.
 */
export declare class Wllama {
  constructor(pathConfig: WllamaPathConfig);
  /** True after a successful loadModelFromUrl until exit() is called. */
  isModelLoaded(): boolean;
  /** Downloads (or reads from cache) a GGUF and loads it. Throws on failure. */
  loadModelFromUrl(url: string, params?: LoadModelParams): Promise<void>;
  /**
   * Runs a chat completion. NovaOS always uses `stream: true` + `onData`, so
   * deltas arrive through the callback and the promise resolves with `void`
   * (wllama 4.x); the non-streaming overload (resolving with the complete
   * result) is not used and not declared. An aborted request rejects with an
   * error whose `name` is 'AbortError'.
   */
  createChatCompletion(options: ChatCompletionOptions & { stream: true; onData: (chunk: ChatCompletionChunk | undefined) => void }): Promise<void>;
  /** Unload the model and free memory. Safe when nothing is loaded. */
  exit(): Promise<void>;
}
