// The assistant wire protocol (worker ↔ glue): every glue→worker message is
// narrowed on arrival (both sides may be partial after a structured clone),
// and the chat picker gets a newest-first summary.

import { describe, expect, it } from 'vitest';
import { parseGlueMessage, summarizeChats, type ChatSummary } from './protocol';
import type { Chat } from './store';

describe('parseGlueMessage', () => {
  it('rejects non-objects and unknown kinds', () => {
    expect(parseGlueMessage(null)).toBeNull();
    expect(parseGlueMessage('submit')).toBeNull();
    expect(parseGlueMessage(42)).toBeNull();
    expect(parseGlueMessage({})).toBeNull();
    expect(parseGlueMessage({ kind: 'launch-rockets' })).toBeNull();
  });

  it('parses submit but drops empty text', () => {
    expect(parseGlueMessage({ kind: 'submit', text: 'open files' })).toEqual({
      kind: 'submit',
      text: 'open files',
    });
    expect(parseGlueMessage({ kind: 'submit', text: '   ' })).toBeNull();
    expect(parseGlueMessage({ kind: 'submit' })).toBeNull();
    expect(parseGlueMessage({ kind: 'submit', text: 7 })).toBeNull();
  });

  it('parses the argument-less messages', () => {
    expect(parseGlueMessage({ kind: 'stop' })).toEqual({ kind: 'stop' });
    expect(parseGlueMessage({ kind: 'chat-new' })).toEqual({ kind: 'chat-new' });
  });

  it('parses mic with and without a device', () => {
    expect(parseGlueMessage({ kind: 'mic', on: true })).toEqual({ kind: 'mic', on: true });
    expect(parseGlueMessage({ kind: 'mic', on: false, deviceId: 'dev-1' })).toEqual({
      kind: 'mic',
      on: false,
      deviceId: 'dev-1',
    });
    expect(parseGlueMessage({ kind: 'mic' })).toBeNull();
    expect(parseGlueMessage({ kind: 'mic', on: 'yes' })).toBeNull();
  });

  it('parses confirm, load-model, settings and chat navigation', () => {
    expect(parseGlueMessage({ kind: 'confirm', approve: true })).toEqual({ kind: 'confirm', approve: true });
    expect(parseGlueMessage({ kind: 'confirm', approve: 'yes' })).toBeNull();
    expect(parseGlueMessage({ kind: 'load-model', modelId: 'qwen3-0.6b' })).toEqual({
      kind: 'load-model',
      modelId: 'qwen3-0.6b',
    });
    expect(parseGlueMessage({ kind: 'load-model', modelId: '' })).toBeNull();
    expect(parseGlueMessage({ kind: 'settings', patch: { speed: 1.2 } })).toEqual({
      kind: 'settings',
      patch: { speed: 1.2 },
    });
    expect(parseGlueMessage({ kind: 'settings', patch: 'nope' })).toBeNull();
    expect(parseGlueMessage({ kind: 'chat-open', id: 'c1' })).toEqual({ kind: 'chat-open', id: 'c1' });
    expect(parseGlueMessage({ kind: 'chat-delete', id: 'c1' })).toEqual({ kind: 'chat-delete', id: 'c1' });
    expect(parseGlueMessage({ kind: 'chat-open' })).toBeNull();
  });

  it('parses editor-dirty only with a path and a boolean', () => {
    expect(parseGlueMessage({ kind: 'editor-dirty', path: '/home/user/a.txt', dirty: true })).toEqual({
      kind: 'editor-dirty',
      path: '/home/user/a.txt',
      dirty: true,
    });
    expect(parseGlueMessage({ kind: 'editor-dirty', path: '/a', dirty: 'yes' })).toBeNull();
    expect(parseGlueMessage({ kind: 'editor-dirty', dirty: true })).toBeNull();
  });
});

describe('summarizeChats', () => {
  it('projects to summaries, newest first, without touching the input', () => {
    const chats: Chat[] = [
      { id: 'a', title: 'Older', updatedAt: 10, messages: [{ role: 'user', text: 'x', ts: 1 }] },
      { id: 'b', title: 'Newer', updatedAt: 20, messages: [] },
    ];
    const summary: ChatSummary[] = summarizeChats(chats);
    expect(summary).toEqual([
      { id: 'b', title: 'Newer', updatedAt: 20 },
      { id: 'a', title: 'Older', updatedAt: 10 },
    ]);
    expect(chats[0]?.id).toBe('a'); // input order untouched
    expect(summary[0]).not.toBe(chats[1]);
  });
});
