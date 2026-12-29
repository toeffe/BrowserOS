// The AI model catalog and chat-parameter helpers (models.ts): catalog
// invariants, the context-fitting and sampling clamps the ai.generate path
// relies on (docs/INTEGRATION_PLAN.md §3 — ported from the upstream LLM app).

import { describe, expect, it } from 'vitest';
import { MODELS, findModel, messagesForModel, sampling, tokensOf } from './models';
import type { ChatModel } from './models';

/** A minimal catalog entry for the pure-helper tests. */
function testModel(overrides: Partial<ChatModel> = {}): ChatModel {
  return {
    id: 'test',
    name: 'Test',
    url: '/models/test.gguf',
    ramMb: 100,
    nCtx: 2048,
    temperature: 0.7,
    topK: 40,
    topP: 0.9,
    repeatPenalty: 1.1,
    thinkingKey: null,
    maxTokens: 1024,
    ...overrides,
  };
}

describe('MODELS catalog', () => {
  it('ships the 11 upstream models with DeepSeek excluded', () => {
    // docs/DECISIONS.md: DeepSeek was the only `gpu: true` model, so the
    // WebGPU layer count stays 0 and the fallback in llm.ts stays dormant.
    expect(MODELS).toHaveLength(11);
    expect(MODELS.some((model) => model.id === 'deepseek')).toBe(false);
    expect(MODELS.every((model) => model.gpu !== true)).toBe(true);
  });

  it('has unique ids, names and usable sampling defaults', () => {
    const ids = new Set(MODELS.map((model) => model.id));
    expect(ids.size).toBe(MODELS.length);
    for (const model of MODELS) {
      expect(model.name, model.id).not.toBe('');
      // Absolute Hugging Face URLs, except the same-origin bundled MiniMind-3.
      const absolute = model.url.startsWith('http') || model.url.startsWith('/models/');
      expect(absolute, model.id).toBe(true);
      expect(model.nCtx, model.id).toBeGreaterThan(0);
      expect(model.temperature, model.id).toBeGreaterThan(0);
      expect(model.topK, model.id).toBeGreaterThan(0);
      expect(model.topP, model.id).toBeGreaterThan(0);
      expect(model.repeatPenalty, model.id).toBeGreaterThan(1);
    }
  });

  it('bundles MiniMind-3 same-origin so it needs no network', () => {
    const minimind = findModel('minimind-3');
    expect(minimind).toBeDefined();
    expect(minimind?.url.startsWith('/models/')).toBe(true);
    // nCtx 2048 → the completion cap stays at 1024 (chatModel default rule).
    expect(minimind?.maxTokens).toBe(1024);
    expect(minimind?.thinkingKey).toBe('open_thinking');
  });

  it('gives the Qwen3 family the enable_thinking kwarg and 2048-token caps', () => {
    for (const id of ['qwen3-0.6b', 'qwen3-1.7b']) {
      const model = findModel(id);
      expect(model, id).toBeDefined();
      expect(model?.thinkingKey).toBe('enable_thinking');
      expect(model?.maxTokens).toBe(2048);
      expect(model?.topK).toBe(20);
      expect(model?.topP).toBe(0.8);
    }
  });

  it('findModel returns undefined for unknown ids', () => {
    expect(findModel('gpt-9')).toBeUndefined();
    expect(findModel('')).toBeUndefined();
  });
});

describe('tokensOf', () => {
  it('estimates roughly one token per four characters plus six', () => {
    expect(tokensOf('')).toBe(6);
    expect(tokensOf('abcd')).toBe(7);
    expect(tokensOf('abcdefgh')).toBe(8);
    expect(tokensOf('abcdefghi')).toBe(9);
  });
});

describe('messagesForModel', () => {
  const model = testModel({ nCtx: 2048 });

  it('keeps a short conversation whole', () => {
    const messages = [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: 'hello' },
      { role: 'assistant' as const, content: 'hi' },
    ];
    const fitted = messagesForModel(messages, model, 512);
    expect(fitted.payload).toEqual(messages);
    expect(fitted.dropped).toBe(0);
  });

  it('keeps the head and the newest messages that fit, counting the drops', () => {
    const head = { role: 'system' as const, content: 'x'.repeat(400) };
    const messages: Array<{ role: 'system' | 'user'; content: string }> = [head];
    // Each message costs ~17 tokens; the limit is 2048 - 64 = 1984, so only
    // ~110 of the 300 turns fit after the head and the rest are dropped.
    for (let i = 0; i < 300; i += 1) {
      messages.push({ role: 'user' as const, content: `message number ${String(i).padStart(3, '0')}` });
    }
    const fitted = messagesForModel(messages, model, 64);
    expect(fitted.payload[0]).toEqual(head);
    expect(fitted.dropped).toBeGreaterThan(0);
    // The kept tail is the newest messages, in order.
    const kept = fitted.payload.slice(1);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.at(-1)?.content).toBe(messages.at(-1)?.content);
    expect(fitted.payload.length + fitted.dropped).toBe(messages.length);
  });

  it('always keeps at least the newest message even when it alone overflows', () => {
    const head = { role: 'system' as const, content: 'sys' };
    const giant = { role: 'user' as const, content: 'x'.repeat(20_000) };
    const fitted = messagesForModel([head, giant], model, 64);
    expect(fitted.payload).toEqual([head, giant]);
    expect(fitted.dropped).toBe(0);
  });

  it('handles a system-only conversation', () => {
    const head = { role: 'system' as const, content: 'sys' };
    const fitted = messagesForModel([head], model, 512);
    expect(fitted.payload).toEqual([head]);
    expect(fitted.dropped).toBe(0);
  });

  it('synthesises a head when the array starts empty', () => {
    const fitted = messagesForModel([], model, 512);
    expect(fitted.payload).toEqual([{ role: 'system', content: '' }]);
  });
});

describe('sampling', () => {
  const model = testModel();

  it('falls back to the model defaults when no params are passed', () => {
    // Upstream's quirk: repeat_penalty falls back to 1 (the `|| 1` in the
    // clamp), while temperature falls back to the model's own value.
    expect(sampling(model)).toEqual({
      max_tokens: 1024,
      temperature: 0.7,
      top_k: 40,
      top_p: 0.9,
      repeat_penalty: 1,
    });
  });

  it('carries no chat_template_kwargs for models without a thinking key', () => {
    expect(sampling(model, { thinking: true })).not.toHaveProperty('chat_template_kwargs');
  });

  it('sets the thinking kwarg to exactly what the caller asked', () => {
    const thinker = testModel({ thinkingKey: 'enable_thinking' });
    expect(sampling(thinker, { thinking: true }).chat_template_kwargs).toEqual({ enable_thinking: true });
    expect(sampling(thinker, { thinking: false }).chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(sampling(thinker).chat_template_kwargs).toEqual({ enable_thinking: false });
  });

  it('clamps maxTokens into [16, model.maxTokens]', () => {
    expect(sampling(model, { maxTokens: 3 }).max_tokens).toBe(16);
    expect(sampling(model, { maxTokens: 500 }).max_tokens).toBe(500);
    expect(sampling(model, { maxTokens: 1_000_000 }).max_tokens).toBe(1024);
  });

  it('clamps temperature into [0, 2] and repeats the model default for NaN', () => {
    expect(sampling(model, { temperature: 5 }).temperature).toBe(2);
    expect(sampling(model, { temperature: -1 }).temperature).toBe(0);
    expect(sampling(model, { temperature: 0.3 }).temperature).toBe(0.3);
    expect(sampling(model, { temperature: Number.NaN }).temperature).toBe(0.7);
    expect(sampling(model, { temperature: Number.POSITIVE_INFINITY }).temperature).toBe(0.7);
  });

  it('clamps repeatPenalty into [1, 2]', () => {
    expect(sampling(model, { repeatPenalty: 0.2 }).repeat_penalty).toBe(1);
    expect(sampling(model, { repeatPenalty: 9 }).repeat_penalty).toBe(2);
    expect(sampling(model, { repeatPenalty: 1.3 }).repeat_penalty).toBe(1.3);
  });

  it('ignores NaN maxTokens and falls back to the model cap', () => {
    expect(sampling(model, { maxTokens: Number.NaN }).max_tokens).toBe(1024);
  });
});
