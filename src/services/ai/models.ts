// The AI service's model catalog and chat-parameter helpers, ported from the
// upstream LLM app (app.js: MODELS, chatModel, sampling, messagesForModel,
// tokensOf). The DeepSeek entry is excluded (docs/DECISIONS.md: it was the
// only `gpu: true` model, so the WebGPU layer count stays 0 and the
// WebGPU→CPU fallback in llm.ts stays dormant). MiniMind-3 ships with the
// repo, so its URL is a same-origin /models/ path; the rest download from
// Hugging Face on demand — nothing loads until the user asks (plan §3).

import type { AiChatMessage } from '../../kernel/syscalls';

/** One chat model in the catalog. */
export interface ChatModel {
  id: string;
  /** Human-readable name for the UI. */
  name: string;
  /** Absolute URL of the GGUF (same-origin for bundled models). */
  url: string;
  /** Approximate resident memory in MB (shown before downloading). */
  ramMb: number;
  /** The model's context window, in tokens. */
  nCtx: number;
  temperature: number;
  topK: number;
  topP: number;
  repeatPenalty: number;
  /**
   * Chat-template kwarg that toggles the model's thinking mode (MiniMind-3
   * uses `open_thinking`, the Qwen3 family `enable_thinking`). Null for
   * models without a thinking mode.
   */
  thinkingKey: string | null;
  /** Default completion cap; the caller may ask for less, never more. */
  maxTokens: number;
  /**
   * Opt-in WebGPU offload. No catalog entry sets this (DeepSeek — the only
   * upstream `gpu: true` model — is excluded per docs/DECISIONS.md), so
   * gpuLayerCount() in llm.ts always returns 0 and the fallback stays
   * dormant, exactly as the plan requires.
   */
  gpu?: boolean;
}

/** The upstream chatModel() defaults, one entry per catalog line. */
function chatModel(spec: Omit<ChatModel, 'temperature' | 'topK' | 'topP' | 'repeatPenalty' | 'thinkingKey' | 'maxTokens'> & Partial<Pick<ChatModel, 'temperature' | 'topK' | 'topP' | 'repeatPenalty' | 'thinkingKey' | 'maxTokens' | 'gpu'>>): ChatModel {
  return {
    temperature: 0.7,
    topK: 40,
    topP: 0.9,
    repeatPenalty: 1.1,
    thinkingKey: null,
    maxTokens: spec.nCtx > 2048 ? 2048 : 1024,
    ...spec,
  };
}

/**
 * The catalog, smallest first. Upstream ships 12; DeepSeek is excluded (see
 * the ChatModel.gpu note), leaving 11.
 */
export const MODELS: ChatModel[] = [
  chatModel({
    id: 'minimind-3',
    name: 'MiniMind-3 64M Q8',
    url: '/models/llm/minimind-3.q8.gguf',
    ramMb: 169,
    nCtx: 2048,
    repeatPenalty: 1.2,
    thinkingKey: 'open_thinking',
  }),
  chatModel({
    id: 'smollm2-135m',
    name: 'SmolLM2 135M Instruct Q4',
    url: 'https://huggingface.co/unsloth/SmolLM2-135M-Instruct-GGUF/resolve/main/SmolLM2-135M-Instruct-Q4_K_M.gguf',
    ramMb: 225.6,
    nCtx: 2048,
  }),
  chatModel({
    id: 'smollm2-360m',
    name: 'SmolLM2 360M Instruct Q4',
    url: 'https://huggingface.co/unsloth/SmolLM2-360M-Instruct-GGUF/resolve/main/SmolLM2-360M-Instruct-Q4_K_M.gguf',
    ramMb: 418.1,
    nCtx: 2048,
  }),
  chatModel({
    id: 'qwen25-0.5b',
    name: 'Qwen2.5 0.5B Instruct Q4',
    url: 'https://huggingface.co/bartowski/Qwen2.5-0.5B-Instruct-GGUF/resolve/main/Qwen2.5-0.5B-Instruct-Q4_K_M.gguf',
    ramMb: 483.4,
    nCtx: 2048,
  }),
  chatModel({
    id: 'gemma3-1b',
    name: 'Gemma 3 1B Instruct Q4',
    url: 'https://huggingface.co/unsloth/gemma-3-1b-it-GGUF/resolve/main/gemma-3-1b-it-Q4_K_M.gguf',
    ramMb: 875.7,
    nCtx: 4096,
  }),
  chatModel({
    id: 'qwen3-0.6b',
    name: 'Qwen3 0.6B Q4',
    url: 'https://huggingface.co/unsloth/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q4_K_M.gguf',
    ramMb: 906.3,
    nCtx: 4096,
    topK: 20,
    topP: 0.8,
    thinkingKey: 'enable_thinking',
  }),
  chatModel({
    id: 'llama32-1b',
    name: 'Llama 3.2 1B Instruct Q4',
    url: 'https://huggingface.co/unsloth/Llama-3.2-1B-Instruct-GGUF/resolve/main/Llama-3.2-1B-Instruct-Q4_K_M.gguf',
    ramMb: 978.3,
    nCtx: 4096,
  }),
  chatModel({
    id: 'qwen25-1.5b',
    name: 'Qwen2.5 1.5B Instruct Q4',
    url: 'https://huggingface.co/bartowski/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/Qwen2.5-1.5B-Instruct-Q4_K_M.gguf',
    ramMb: 1132.4,
    nCtx: 4096,
  }),
  chatModel({
    id: 'qwen3-1.7b',
    name: 'Qwen3 1.7B Q4',
    url: 'https://huggingface.co/unsloth/Qwen3-1.7B-GGUF/resolve/main/Qwen3-1.7B-Q4_K_M.gguf',
    ramMb: 1584.1,
    nCtx: 4096,
    topK: 20,
    topP: 0.8,
    thinkingKey: 'enable_thinking',
  }),
  chatModel({
    id: 'smollm2-1.7b',
    name: 'SmolLM2 1.7B Instruct Q4',
    url: 'https://huggingface.co/unsloth/SmolLM2-1.7B-Instruct-GGUF/resolve/main/SmolLM2-1.7B-Instruct-Q4_K_M.gguf',
    ramMb: 1854.7,
    nCtx: 4096,
  }),
  chatModel({
    id: 'llama32-3b',
    name: 'Llama 3.2 3B Instruct Q4',
    url: 'https://huggingface.co/unsloth/Llama-3.2-3B-Instruct-GGUF/resolve/main/Llama-3.2-3B-Instruct-Q4_K_M.gguf',
    ramMb: 2453.8,
    nCtx: 4096,
  }),
];

/** The catalog entry for an id, or undefined. */
export function findModel(id: string): ChatModel | undefined {
  return MODELS.find((model) => model.id === id);
}

/** Rough token estimate for one message's content (upstream's heuristic). */
export function tokensOf(text: string): number {
  return Math.ceil(String(text || '').length / 4) + 6;
}

/**
 * Fit a conversation into the model's context: keep the head (the system
 * prompt) plus as many of the newest messages as fit under `nCtx - reserve`
 * tokens. Upstream's messagesForModel(); `reserve` is the completion budget
 * so the model always has room to answer.
 */
export function messagesForModel(
  messages: AiChatMessage[],
  model: ChatModel,
  reserve: number,
): { payload: AiChatMessage[]; dropped: number } {
  const limit = Math.max(32, model.nCtx - reserve);
  const head = messages[0];
  const kept: AiChatMessage[] = [];
  let used = tokensOf((head?.content ?? '').toString()) + 4;
  for (let i = messages.length - 1; i >= 1; i--) {
    const message = messages[i];
    if (!message) continue;
    const cost = tokensOf(message.content);
    if (used + cost > limit && kept.length) break;
    kept.push(message);
    used += cost;
  }
  kept.reverse();
  return { payload: [head ?? { role: 'system', content: '' }, ...kept], dropped: messages.length - 1 - kept.length };
}

/** The sampling knobs a caller may pass to ai.generate. */
export interface GenerateParams {
  /** Completion cap; clamped to the model's maxTokens (and to >= 16). */
  maxTokens?: number;
  /** 0–2; defaults to the model's temperature. */
  temperature?: number;
  /** 1–2; defaults to the model's repeatPenalty. */
  repeatPenalty?: number;
  /** Toggle the model's thinking mode (no-op for models without one). */
  thinking?: boolean;
}

/** The wllama sampling fields, clamped exactly as the upstream UI clamps them. */
export interface SamplingSettings {
  max_tokens: number;
  temperature: number;
  top_k: number;
  top_p: number;
  repeat_penalty: number;
  chat_template_kwargs?: Record<string, unknown>;
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : NaN;
}

/**
 * Build the sampling settings for one generation. Mirrors the upstream
 * sampling(): every knob is clamped into the range the model can honour, and
 * missing values fall back to the model's own defaults.
 */
export function sampling(model: ChatModel, params?: GenerateParams): SamplingSettings {
  const maxTokens = Math.min(model.maxTokens, Math.max(16, asNumber(params?.maxTokens) || model.maxTokens));
  const temperature = Math.min(2, Math.max(0, asNumber(params?.temperature)));
  const repeatPenalty = Math.min(2, Math.max(1, asNumber(params?.repeatPenalty) || 1));
  const settings: SamplingSettings = {
    max_tokens: maxTokens,
    temperature: Number.isFinite(temperature) ? temperature : model.temperature,
    top_k: model.topK,
    top_p: model.topP,
    repeat_penalty: Number.isFinite(repeatPenalty) ? repeatPenalty : model.repeatPenalty,
  };
  if (model.thinkingKey !== null) settings.chat_template_kwargs = { [model.thinkingKey]: params?.thinking === true };
  return settings;
}
