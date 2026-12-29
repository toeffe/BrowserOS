// Pure persistence + derivation helpers for the assistant app (worker side),
// unit-testable without a browser (docs/INTEGRATION_PLAN.md §4.5). The worker
// owns the files under /home/user/.assistant/ (no `storage` capability in the
// manifest — chats are fs, not localStorage); this module is the only place
// that knows their shapes. Nothing here touches the DOM or the syscall client.

import type { AiChatMessage } from '../../kernel/syscalls';

/** The assistant's persisted settings (settings.json). */
export interface AssistantSettings {
  /** Catalog id of the model to load; preselected for new users (§4.4). */
  modelId: string | null;
  /** True once the user accepted the first Hugging Face download (§4.4). */
  downloadConsent: boolean;
  /** speechSynthesis voice name for spoken replies; null = engine default. */
  voice: string | null;
  /** Speech rate multiplier (0.5–2). */
  speed: number;
  /** Speak replies aloud (default on). */
  speakReplies: boolean;
  /** Sampling temperature override; null = the agent default (0.1). */
  temperature: number | null;
  /** Completion cap override; null = the model default. */
  maxTokens: number | null;
  /** System prompt override; null = the agent default. */
  systemPrompt: string | null;
  /** Exact mic device id; '' = system default. */
  micDeviceId: string;
}

export const DEFAULT_SETTINGS: AssistantSettings = {
  // Qwen3 0.6B Q4 is the base model: preselected, ~397 MB download, ~910 MB
  // RAM, 4096 context (plan §4.4).
  modelId: 'qwen3-0.6b',
  downloadConsent: false,
  voice: null,
  speed: 1,
  speakReplies: true,
  temperature: null,
  maxTokens: null,
  systemPrompt: null,
  micDeviceId: '',
};

/** One persisted transcript message. */
export interface ChatMessage {
  role: 'user' | 'assistant';
  text: string;
  ts: number;
}

/** One conversation. */
export interface Chat {
  id: string;
  title: string;
  updatedAt: number;
  messages: ChatMessage[];
}

/** Messages kept per chat (oldest dropped past the cap). */
export const CHAT_MESSAGE_CAP = 200;
/** Conversations kept in total (oldest dropped past the cap). */
export const CHAT_LIST_CAP = 20;
/** How many recent messages feed the LLM fallback as history. */
export const HISTORY_MESSAGES = 8;
/** Title length before ellipsis. */
const TITLE_MAX = 48;

let chatSeq = 0;

/** A fresh empty chat; the id is unique within the session. */
export function newChat(now: number): Chat {
  chatSeq += 1;
  return { id: `chat-${now.toString(36)}-${chatSeq.toString(36)}`, title: 'New chat', updatedAt: now, messages: [] };
}

/**
 * Validate/normalize a settings object: every field falls back to its default
 * when missing or wrongly typed, numeric knobs are clamped into the ranges
 * the engines honour. Used for both the loaded file and settings patches.
 */
export function parseSettings(raw: unknown): AssistantSettings {
  const value = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const result: AssistantSettings = { ...DEFAULT_SETTINGS };
  if (typeof value['modelId'] === 'string' && value['modelId'] !== '') result.modelId = value['modelId'];
  if (value['modelId'] === null) result.modelId = null;
  if (typeof value['downloadConsent'] === 'boolean') result.downloadConsent = value['downloadConsent'];
  if (typeof value['voice'] === 'string' && value['voice'] !== '') result.voice = value['voice'];
  if (typeof value['speakReplies'] === 'boolean') result.speakReplies = value['speakReplies'];
  if (typeof value['speed'] === 'number' && Number.isFinite(value['speed'])) {
    result.speed = Math.min(2, Math.max(0.5, value['speed']));
  }
  if (typeof value['temperature'] === 'number' && Number.isFinite(value['temperature'])) {
    result.temperature = Math.min(2, Math.max(0, value['temperature']));
  }
  if (typeof value['maxTokens'] === 'number' && Number.isFinite(value['maxTokens'])) {
    result.maxTokens = Math.min(8192, Math.max(16, Math.round(value['maxTokens'])));
  }
  if (typeof value['systemPrompt'] === 'string' && value['systemPrompt'].trim() !== '') {
    result.systemPrompt = value['systemPrompt'];
  }
  if (typeof value['micDeviceId'] === 'string') result.micDeviceId = value['micDeviceId'];
  return result;
}

/** Validate a loaded chats.json payload: newest first, bad entries dropped. */
export function parseChats(raw: unknown): Chat[] {
  if (!Array.isArray(raw)) return [];
  const chats: Chat[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue;
    const value = entry as Record<string, unknown>;
    if (typeof value['id'] !== 'string' || value['id'] === '') continue;
    const messages: ChatMessage[] = [];
    if (Array.isArray(value['messages'])) {
      for (const item of value['messages']) {
        if (typeof item !== 'object' || item === null) continue;
        const message = item as Record<string, unknown>;
        if (message['role'] !== 'user' && message['role'] !== 'assistant') continue;
        if (typeof message['text'] !== 'string') continue;
        messages.push({
          role: message['role'],
          text: message['text'],
          ts: typeof message['ts'] === 'number' && Number.isFinite(message['ts']) ? message['ts'] : 0,
        });
      }
    }
    chats.push({
      id: value['id'],
      title: typeof value['title'] === 'string' && value['title'] !== '' ? value['title'] : 'New chat',
      updatedAt: typeof value['updatedAt'] === 'number' && Number.isFinite(value['updatedAt']) ? value['updatedAt'] : 0,
      messages: messages.slice(-CHAT_MESSAGE_CAP),
    });
  }
  // Newest first; drop everything past the list cap.
  return chats.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, CHAT_LIST_CAP);
}

/** Append one message to a chat (returns a new chat; the list cap is separate). */
export function appendMessage(chat: Chat, role: ChatMessage['role'], text: string, now: number): Chat {
  const messages = [...chat.messages, { role, text, ts: now }].slice(-CHAT_MESSAGE_CAP);
  const title =
    chat.title === 'New chat' && role === 'user'
      ? text.trim().length > TITLE_MAX
        ? `${text.trim().slice(0, TITLE_MAX)}…`
        : text.trim()
      : chat.title;
  return { ...chat, title, updatedAt: now, messages };
}

/** The recent messages of a chat as LLM context (oldest first). */
export function historyFor(chat: Chat | undefined): AiChatMessage[] {
  if (chat === undefined) return [];
  return chat.messages.slice(-HISTORY_MESSAGES).map((message) => ({ role: message.role, content: message.text }));
}

/**
 * Resolve a spoken reply to a confirmation decision (plan §4.3): null when
 * the utterance is neither a yes nor a no — the caller cancels the pending
 * question with it. Only leading words count, so "no way" still reads as no.
 */
export function spokenDecision(text: string): boolean | null {
  const words = text.toLowerCase().trim().replace(/[^a-z\s']/g, ' ').replace(/\s+/g, ' ').trim();
  if (/^(yes|yeah|yep|yup|sure|ok|okay|confirm|do it|go ahead|please do)\b/.test(words)) return true;
  if (/^(no|nope|nah|cancel|stop|don't|dont|do not|never)\b/.test(words)) return false;
  return null;
}