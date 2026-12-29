// Wire protocol between the assistant worker and its main-thread glue.
// Worker → glue messages are `app` payloads (kernel routes them by pid to
// AppGlue.handle); glue → worker messages are 'ui'-topic pushes the worker
// receives in its client's onHost handler. Both sides validate on arrival —
// neither trusts the other — and every field is optional-checked, because
// messages cross a structured-clone boundary and may be partial.

import type { ConfirmRequest } from '../../agent/confirm';
import type { AssistantSettings, Chat, ChatMessage } from './store';

/** Overall assistant state, pushed whenever any piece changes. */
export interface AssistantStatus {
  /** True once a model finished loading (ai.load succeeded). */
  modelLoaded: boolean;
  /** Catalog id of the loaded (or loading) model; null when none. */
  modelId: string | null;
  /** True while a turn (agent.handle) is running. */
  busy: boolean;
  /** True while ai.listen is on and the mic pipeline is up. */
  micOn: boolean;
  /** The mic pipeline's own state line ("Hearing you…", errors); null = off. */
  micState: string | null;
  /** True while speechSynthesis is speaking a reply. */
  speaking: boolean;
  /** Last error worth showing (load failure, mic failure); null clears. */
  error: string | null;
}

/** Messages the worker sends to the glue (app payload `payload` fields). */
export type AssistantToGlue =
  | { type: 'status'; status: AssistantStatus }
  | { type: 'load-progress'; modelId: string; loaded: number; total: number }
  | { type: 'chat'; chatId: string | null; messages: ChatMessage[] }
  | { type: 'chats'; chats: { id: string; title: string; updatedAt: number }[] }
  | { type: 'delta'; text: string }
  | { type: 'confirm'; request: ConfirmRequest }
  | { type: 'confirm-resolved' }
  | { type: 'settings'; settings: AssistantSettings }
  | { type: 'action'; line: string }
  | { type: 'mic-level'; level: number }
  | { type: 'toast'; message: string; level: 'info' | 'error' };

/** Messages the glue (and main.ts) send to the worker ('ui' topic pushes). */
export type GlueToWorker =
  | { kind: 'submit'; text: string }
  | { kind: 'stop' }
  | { kind: 'mic'; on: boolean; deviceId?: string }
  | { kind: 'confirm'; approve: boolean }
  | { kind: 'load-model'; modelId: string }
  | { kind: 'settings'; patch: Partial<AssistantSettings> }
  | { kind: 'chat-new' }
  | { kind: 'chat-open'; id: string }
  | { kind: 'chat-delete'; id: string }
  | { kind: 'editor-dirty'; path: string; dirty: boolean };

/** Narrow an unknown push payload to a known glue→worker message, or null. */
export function parseGlueMessage(raw: unknown): GlueToWorker | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = raw as Record<string, unknown>;
  switch (value['kind']) {
    case 'submit':
      return typeof value['text'] === 'string' && value['text'].trim() !== ''
        ? { kind: 'submit', text: value['text'] }
        : null;
    case 'stop':
      return { kind: 'stop' };
    case 'mic': {
      if (typeof value['on'] !== 'boolean') return null;
      const deviceId = typeof value['deviceId'] === 'string' ? value['deviceId'] : undefined;
      return deviceId === undefined ? { kind: 'mic', on: value['on'] } : { kind: 'mic', on: value['on'], deviceId };
    }
    case 'confirm':
      return typeof value['approve'] === 'boolean' ? { kind: 'confirm', approve: value['approve'] } : null;
    case 'load-model':
      return typeof value['modelId'] === 'string' && value['modelId'] !== ''
        ? { kind: 'load-model', modelId: value['modelId'] }
        : null;
    case 'settings':
      return typeof value['patch'] === 'object' && value['patch'] !== null
        ? { kind: 'settings', patch: value['patch'] as Partial<AssistantSettings> }
        : null;
    case 'chat-new':
      return { kind: 'chat-new' };
    case 'chat-open':
      return typeof value['id'] === 'string' ? { kind: 'chat-open', id: value['id'] } : null;
    case 'chat-delete':
      return typeof value['id'] === 'string' ? { kind: 'chat-delete', id: value['id'] } : null;
    case 'editor-dirty':
      return typeof value['path'] === 'string' && typeof value['dirty'] === 'boolean'
        ? { kind: 'editor-dirty', path: value['path'], dirty: value['dirty'] }
        : null;
    default:
      return null;
  }
}

/** Chat summaries for the picker (the worker keeps full messages). */
export type ChatSummary = { id: string; title: string; updatedAt: number };

/** Summarise a chat list for the picker, newest first. */
export function summarizeChats(chats: Chat[]): ChatSummary[] {
  return [...chats]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map(({ id, title, updatedAt }) => ({ id, title, updatedAt }));
}
