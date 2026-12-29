// Persistence + derivation helpers for the assistant app (plan §4.5): the
// settings file validates and clamps every knob, the chat file drops bad
// entries and keeps newest-first within caps, titles come from the first user
// message, and spoken confirmations resolve to yes/no/null.

import { describe, expect, it } from 'vitest';
import {
  CHAT_LIST_CAP,
  CHAT_MESSAGE_CAP,
  DEFAULT_SETTINGS,
  HISTORY_MESSAGES,
  appendMessage,
  historyFor,
  newChat,
  parseChats,
  parseSettings,
  spokenDecision,
  type Chat,
} from './store';

describe('parseSettings', () => {
  it('falls back to every default for garbage input', () => {
    expect(parseSettings(undefined)).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings(42)).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings({ speed: 'fast', temperature: 'hot', maxTokens: 'lots' })).toEqual(DEFAULT_SETTINGS);
  });

  it('clamps speed, temperature and max tokens into engine ranges', () => {
    const result = parseSettings({ speed: 9, temperature: -3, maxTokens: 99999 });
    expect(result.speed).toBe(2);
    expect(result.temperature).toBe(0);
    expect(result.maxTokens).toBe(8192);
    const low = parseSettings({ speed: 0.01, temperature: 7, maxTokens: 2 });
    expect(low.speed).toBe(0.5);
    expect(low.temperature).toBe(2);
    expect(low.maxTokens).toBe(16);
  });

  it('rounds max tokens to whole numbers', () => {
    expect(parseSettings({ maxTokens: 400.6 }).maxTokens).toBe(401);
  });

  it('honours an explicit null model but ignores empty strings', () => {
    expect(parseSettings({ modelId: null }).modelId).toBeNull();
    expect(parseSettings({ modelId: '' }).modelId).toBe(DEFAULT_SETTINGS.modelId);
    expect(parseSettings({ modelId: 'minimind-3' }).modelId).toBe('minimind-3');
  });

  it('keeps voice and system prompt only when meaningful', () => {
    expect(parseSettings({ voice: '' }).voice).toBeNull();
    expect(parseSettings({ voice: 'Samantha' }).voice).toBe('Samantha');
    expect(parseSettings({ systemPrompt: '   ' }).systemPrompt).toBeNull();
    expect(parseSettings({ systemPrompt: 'Be brief.' }).systemPrompt).toBe('Be brief.');
  });

  it('carries booleans, mic device and consent through', () => {
    const result = parseSettings({ downloadConsent: true, speakReplies: false, micDeviceId: 'dev-1' });
    expect(result.downloadConsent).toBe(true);
    expect(result.speakReplies).toBe(false);
    expect(result.micDeviceId).toBe('dev-1');
  });
});

describe('parseChats', () => {
  it('returns [] for non-arrays', () => {
    expect(parseChats(undefined)).toEqual([]);
    expect(parseChats({})).toEqual([]);
  });

  it('drops bad entries and bad messages, keeps the rest', () => {
    const chats = parseChats([
      null,
      42,
      { id: '', title: 'x', updatedAt: 1, messages: [] },
      {
        id: 'a',
        title: 'Keep me',
        updatedAt: 100,
        messages: [
          { role: 'user', text: 'hi', ts: 1 },
          { role: 'system', text: 'not a role' },
          { role: 'assistant' },
          { role: 'assistant', text: 'hello', ts: 'nope' },
        ],
      },
    ]);
    expect(chats).toHaveLength(1);
    expect(chats[0]?.messages).toEqual([
      { role: 'user', text: 'hi', ts: 1 },
      { role: 'assistant', text: 'hello', ts: 0 },
    ]);
  });

  it('sorts newest first and caps the list', () => {
    const many = Array.from({ length: CHAT_LIST_CAP + 5 }, (_, i) => ({
      id: `chat-${i}`,
      title: `Chat ${i}`,
      updatedAt: i,
      messages: [],
    }));
    const chats = parseChats(many);
    expect(chats).toHaveLength(CHAT_LIST_CAP);
    expect(chats[0]?.id).toBe(`chat-${CHAT_LIST_CAP + 4}`);
    expect(chats[0]?.updatedAt).toBe(CHAT_LIST_CAP + 4);
  });

  it('caps each chat at the newest CHAT_MESSAGE_CAP messages', () => {
    const messages = Array.from({ length: CHAT_MESSAGE_CAP + 50 }, (_, i) => ({
      role: 'user',
      text: `msg ${i}`,
      ts: i,
    }));
    const chats = parseChats([{ id: 'a', title: 't', updatedAt: 1, messages }]);
    expect(chats[0]?.messages).toHaveLength(CHAT_MESSAGE_CAP);
    expect(chats[0]?.messages[CHAT_MESSAGE_CAP - 1]?.text).toBe(`msg ${CHAT_MESSAGE_CAP + 49}`);
  });

  it('defaults a missing title and timestamp', () => {
    const chats = parseChats([{ id: 'a', messages: [] }]);
    expect(chats[0]?.title).toBe('New chat');
    expect(chats[0]?.updatedAt).toBe(0);
  });
});

describe('appendMessage', () => {
  it('titles a new chat from its first user message', () => {
    const chat = newChat(1000);
    const titled = appendMessage(chat, 'user', 'open the calculator', 1001);
    expect(titled.title).toBe('open the calculator');
    expect(titled.updatedAt).toBe(1001);
    expect(titled.messages).toEqual([{ role: 'user', text: 'open the calculator', ts: 1001 }]);
  });

  it('truncates long titles with an ellipsis', () => {
    const long = 'x'.repeat(120);
    const chat = appendMessage(newChat(1), 'user', long, 2);
    expect(chat.title).toHaveLength(49); // 48 chars + ellipsis
    expect(chat.title.endsWith('…')).toBe(true);
  });

  it('leaves an established title alone', () => {
    const chat = appendMessage(newChat(1), 'user', 'first', 2);
    const later = appendMessage(chat, 'user', 'second', 3);
    expect(later.title).toBe('first');
  });

  it('does not title from an assistant message', () => {
    const chat = appendMessage(newChat(1), 'assistant', 'Hello!', 2);
    expect(chat.title).toBe('New chat');
  });

  it('caps the stored messages, dropping the oldest', () => {
    let chat: Chat = newChat(1);
    for (let i = 0; i < CHAT_MESSAGE_CAP + 25; i += 1) {
      chat = appendMessage(chat, 'user', `msg ${i}`, i + 2);
    }
    expect(chat.messages).toHaveLength(CHAT_MESSAGE_CAP);
    expect(chat.messages[0]?.text).toBe('msg 25');
    expect(chat.messages[CHAT_MESSAGE_CAP - 1]?.text).toBe(`msg ${CHAT_MESSAGE_CAP + 24}`);
  });
});

describe('historyFor', () => {
  it('returns [] without a chat', () => {
    expect(historyFor(undefined)).toEqual([]);
  });

  it('maps the recent messages, oldest first', () => {
    let chat: Chat = newChat(1);
    for (let i = 0; i < 20; i += 1) {
      chat = appendMessage(chat, i % 2 === 0 ? 'user' : 'assistant', `msg ${i}`, i + 2);
    }
    const history = historyFor(chat);
    expect(history).toHaveLength(HISTORY_MESSAGES);
    expect(history[0]).toEqual({ role: 'user', content: 'msg 12' });
    expect(history[HISTORY_MESSAGES - 1]).toEqual({ role: 'assistant', content: 'msg 19' });
  });
});

describe('spokenDecision', () => {
  it('reads yes-words as approval', () => {
    expect(spokenDecision('yes')).toBe(true);
    expect(spokenDecision('Yeah!')).toBe(true);
    expect(spokenDecision('Okay, go ahead')).toBe(true);
    expect(spokenDecision('please do it')).toBe(true);
  });

  it('reads no-words as rejection', () => {
    expect(spokenDecision('no')).toBe(false);
    expect(spokenDecision('Nope, cancel')).toBe(false);
    expect(spokenDecision("don't")).toBe(false);
    expect(spokenDecision('do not delete it')).toBe(false);
  });

  it('returns null for anything else (the caller cancels)', () => {
    expect(spokenDecision('what is the weather')).toBeNull();
    expect(spokenDecision('maybe later')).toBeNull();
    expect(spokenDecision('')).toBeNull();
  });
});

describe('newChat', () => {
  it('gives every chat a unique id', () => {
    const a = newChat(100);
    const b = newChat(100);
    expect(a.id).not.toBe(b.id);
    expect(a.title).toBe('New chat');
    expect(a.messages).toEqual([]);
  });
});
