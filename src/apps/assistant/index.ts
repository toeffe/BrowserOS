// The assistant app worker (docs/INTEGRATION_PLAN.md §4). It owns the whole
// agent loop: the deterministic parser plus the LLM fallback (src/agent/),
// the confirmation gate, chat persistence under /home/user/.assistant/ (fs,
// not localStorage — the manifest carries no storage capability), the mic
// session (ai.listen — AI pushes route to the calling pid, so the worker that
// listens is the process that hears), and spoken replies (ai.speak).
//
// Everything user-visible travels over the protocol in ./protocol.ts: the
// worker posts `app` payloads to its glue, the glue pushes `ui` messages back.
// Restored windows load settings and chats but never the model or the mic —
// those wait for an explicit user action (plan §4.5).

import { createClient } from '../../kernel/client';
import { createAgent, type Agent, type AgentOptions, type LlmBridge } from '../../agent/agent';
import { createConfirmGate } from '../../agent/confirm';
import type { ToolGateway } from '../../agent/tools';
import {
  CHAT_LIST_CAP,
  DEFAULT_SETTINGS,
  appendMessage,
  historyFor,
  newChat,
  parseChats,
  parseSettings,
  spokenDecision,
  type AssistantSettings,
  type Chat,
} from './store';
import { parseGlueMessage, summarizeChats, type AssistantStatus, type AssistantToGlue } from './protocol';

const client = createClient();

/** Where the assistant keeps its own files (no storage capability needed). */
const DIR = '/home/user/.assistant';
const SETTINGS_PATH = `${DIR}/settings.json`;
const CHATS_PATH = `${DIR}/chats.json`;

const decoder = new TextDecoder();
const encoder = new TextEncoder();

let settings: AssistantSettings = { ...DEFAULT_SETTINGS };
let chats: Chat[] = [];
let currentChatId: string | null = null;
/** The user turn being processed; the agent adds it itself, history skips it. */
let inflightUserText: string | null = null;
/** Unsaved Text Editor paths (pushed by main.ts), for the §4.3 warning. */
const dirtyPaths = new Map<string, boolean>();

const status: AssistantStatus = {
  modelLoaded: false,
  modelId: null,
  busy: false,
  micOn: false,
  micState: null,
  speaking: false,
  error: null,
};

function post(payload: AssistantToGlue): void {
  client.post({ kind: 'app', payload });
}

function pushStatus(): void {
  post({ type: 'status', status: { ...status } });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ------------------------------------------------------------------- gateway

/** The tool gateway is the syscall client itself, plus our own pid. */
const gateway: ToolGateway = {
  call: (method, params) => client.call(method, params),
  post: (message) => client.post(message),
  pid: () => client.pid(),
};

// ---------------------------------------------------------------- LLM bridge

interface PendingGeneration {
  jobId: string;
  /** Content accumulated from gen.delta pushes (fallback when done lacks it). */
  content: string;
  resolve: (text: string) => void;
  reject: (error: Error) => void;
}

let pendingGen: PendingGeneration | null = null;
let genSeq = 0;

/**
 * The agent's window onto ai.generate: one generation at a time (the service
 * rejects a second with EBUSY anyway), results arrive as gen.delta/done/error
 * pushes on the 'ai' topic. generate() resolves the final text; the agent
 * treats a rejection as a failed step.
 */
const llm: LlmBridge = {
  loaded(): boolean {
    return status.modelLoaded;
  },
  generate(messages, params): Promise<string> {
    if (pendingGen !== null) return Promise.reject(new Error('EBUSY: a generation is already in flight'));
    if (!status.modelLoaded) return Promise.reject(new Error('no model is loaded'));
    const jobId = `assistant-${(genSeq += 1)}`;
    return new Promise<string>((resolve, reject) => {
      pendingGen = { jobId, content: '', resolve, reject };
      const callParams: Record<string, unknown> = { jobId, messages };
      if (params !== undefined) callParams['params'] = params;
      void client.call('ai.generate', callParams).catch((error: unknown) => {
        // The call itself can fail (permissions, engine down); a later push
        // for this job must not resolve a promise we already settled.
        if (pendingGen !== null && pendingGen.jobId === jobId) {
          pendingGen = null;
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
  },
  cancel(): void {
    if (pendingGen === null) return;
    void client.call('ai.cancel', { jobId: pendingGen.jobId }).catch(() => undefined);
  },
};

// -------------------------------------------------------------- confirm gate

/** Plan §4.3: the panel is the glue's; the gate here is the single source
 * of truth for one pending question (button replies and spoken yes/no both
 * route through approve/reject; anything else cancels). */
const confirm = createConfirmGate({
  present: (request) => post({ type: 'confirm', request }),
  dismiss: () => post({ type: 'confirm-resolved' }),
});

// --------------------------------------------------------------------- agent

const agentOptions: AgentOptions = {
  gateway,
  confirm,
  llm,
  history: () => {
    const messages = historyFor(chats.find((chat) => chat.id === currentChatId));
    // The in-flight user turn is added by the agent itself — do not repeat it.
    if (inflightUserText !== null) {
      const last = messages[messages.length - 1];
      if (last !== undefined && last.role === 'user' && last.content === inflightUserText) messages.pop();
    }
    return messages;
  },
  editorDirty: (path) => dirtyPaths.get(path) === true,
  onAction: (line) => post({ type: 'action', line }),
};

const agent: Agent = createAgent(agentOptions);

/** Re-derive the agent's gen params / system prompt from the settings. */
function syncAgentSettings(): void {
  const genParams: Record<string, unknown> = {};
  if (settings.temperature !== null) genParams['temperature'] = settings.temperature;
  if (settings.maxTokens !== null) genParams['maxTokens'] = settings.maxTokens;
  if (Object.keys(genParams).length === 0) {
    delete agentOptions.genParams;
  } else {
    agentOptions.genParams = genParams;
  }
  if (settings.systemPrompt !== null) {
    agentOptions.systemPrompt = settings.systemPrompt;
  } else {
    delete agentOptions.systemPrompt;
  }
}

// --------------------------------------------------------------------- chats

function currentChat(): Chat | undefined {
  return chats.find((chat) => chat.id === currentChatId);
}

/** Insert/replace a chat, newest first, capped; keeps currentChatId valid. */
function setChat(chat: Chat): void {
  const index = chats.findIndex((existing) => existing.id === chat.id);
  if (index === -1) chats.unshift(chat);
  else chats[index] = chat;
  chats.sort((a, b) => b.updatedAt - a.updatedAt);
  if (chats.length > CHAT_LIST_CAP) {
    const kept = chats.splice(0, CHAT_LIST_CAP);
    chats = kept;
    if (!chats.some((entry) => entry.id === currentChatId)) currentChatId = chats[0]?.id ?? null;
  }
}

function postChat(): void {
  const chat = currentChat();
  post({ type: 'chat', chatId: chat?.id ?? null, messages: chat?.messages ?? [] });
  post({ type: 'chats', chats: summarizeChats(chats) });
}

async function persistSettings(): Promise<void> {
  try {
    await client.call('fs.mkdir', { path: DIR, recursive: true });
    await client.call('fs.write', { path: SETTINGS_PATH, data: encoder.encode(JSON.stringify(settings)) });
  } catch (error) {
    console.error('assistant could not save settings', error);
  }
}

async function persistChats(): Promise<void> {
  try {
    await client.call('fs.mkdir', { path: DIR, recursive: true });
    await client.call('fs.write', { path: CHATS_PATH, data: encoder.encode(JSON.stringify(chats)) });
  } catch (error) {
    console.error('assistant could not save chats', error);
  }
}

function decodeData(data: unknown): string | null {
  if (typeof data === 'string') return data;
  if (data instanceof Uint8Array) return decoder.decode(data);
  return null;
}

/** Load settings.json and chats.json (first run: defaults + one empty chat). */
async function loadState(): Promise<void> {
  try {
    const reply = (await client.call('fs.read', { path: SETTINGS_PATH })) as { data?: unknown };
    const text = decodeData(reply.data ?? undefined);
    if (text !== null) settings = parseSettings(JSON.parse(text));
  } catch {
    // Missing or unreadable on first run: the defaults stand.
  }
  try {
    const reply = (await client.call('fs.read', { path: CHATS_PATH })) as { data?: unknown };
    const text = decodeData(reply.data ?? undefined);
    if (text !== null) chats = parseChats(JSON.parse(text));
  } catch {
    chats = [];
  }
  if (chats.length === 0) {
    chats = [newChat(Date.now())];
  }
  const first = chats[0];
  if (first !== undefined) currentChatId = first.id;
  post({ type: 'settings', settings });
  postChat();
  pushStatus();
}

// ------------------------------------------------------------------- actions

async function speak(text: string): Promise<void> {
  const params: Record<string, unknown> = { text, speed: settings.speed };
  if (settings.voice !== null) params['voice'] = settings.voice;
  try {
    await client.call('ai.speak', params);
  } catch (error) {
    // Speech is an enhancement; a failure must not lose the turn.
    console.error('assistant could not speak', error);
  }
}

/** One user turn: transcript in, agent loop, transcript out, persisted. */
async function submit(text: string): Promise<void> {
  if (agent.busy()) return;
  // Plan §4.3: any other input cancels a pending confirmation question.
  if (confirm.pending()) confirm.cancelAll();
  const now = Date.now();
  const chat = currentChat() ?? newChat(now);
  setChat(appendMessage(chat, 'user', text, now));
  currentChatId = chat.id;
  inflightUserText = text;
  postChat();
  status.busy = true;
  status.error = null;
  pushStatus();
  try {
    const result = await agent.handle(text);
    if (result.say !== '') {
      const updated = currentChat();
      if (updated !== undefined) setChat(appendMessage(updated, 'assistant', result.say, Date.now()));
      if (settings.speakReplies) void speak(result.say);
    }
  } catch (error) {
    post({ type: 'toast', message: errorText(error), level: 'error' });
  } finally {
    inflightUserText = null;
    status.busy = false;
    pushStatus();
    postChat();
    void persistChats();
  }
}

/** A heard utterance: resolves a pending question, otherwise starts a turn. */
function handleUtterance(text: string): void {
  if (confirm.pending()) {
    const decision = spokenDecision(text);
    if (decision === true) confirm.approve();
    else if (decision === false) confirm.reject();
    else confirm.cancelAll();
    return;
  }
  void submit(text);
}

async function toggleMic(on: boolean, deviceId?: string): Promise<void> {
  const params: Record<string, unknown> = { on };
  const chosen = deviceId ?? (settings.micDeviceId !== '' ? settings.micDeviceId : undefined);
  if (chosen !== undefined) params['deviceId'] = chosen;
  try {
    await client.call('ai.listen', params);
    status.micOn = on;
    if (!on) status.micState = null;
    pushStatus();
  } catch (error) {
    status.micOn = false;
    status.error = errorText(error);
    post({ type: 'toast', message: status.error, level: 'error' });
    pushStatus();
  }
}

async function loadModel(modelId: string): Promise<void> {
  if (status.modelLoaded && status.modelId === modelId) return;
  status.error = null;
  status.modelId = modelId;
  pushStatus();
  try {
    // ai.load resolves {ok:true} immediately; progress/ready/error arrive as
    // 'ai' pushes and drive the status below.
    await client.call('ai.load', { modelId });
  } catch (error) {
    status.modelId = null;
    status.error = errorText(error);
    post({ type: 'toast', message: `Model load failed: ${status.error}`, level: 'error' });
    pushStatus();
  }
}

// ---------------------------------------------------------------- ai pushes

function onAiPush(payload: unknown): void {
  if (typeof payload !== 'object' || payload === null) return;
  const push = payload as Record<string, unknown>;
  switch (push['event']) {
    case 'load.progress': {
      const { modelId, loaded, total } = push;
      if (typeof modelId === 'string' && typeof loaded === 'number' && typeof total === 'number') {
        post({ type: 'load-progress', modelId, loaded, total });
      }
      return;
    }
    case 'load.ready': {
      status.modelLoaded = true;
      status.error = null;
      if (typeof push['modelId'] === 'string') status.modelId = push['modelId'];
      pushStatus();
      return;
    }
    case 'load.error': {
      status.modelLoaded = false;
      status.modelId = null;
      const message = typeof push['message'] === 'string' ? push['message'] : 'the model failed to load';
      status.error = message;
      post({ type: 'toast', message: `Model load failed: ${message}`, level: 'error' });
      pushStatus();
      return;
    }
    case 'gen.delta': {
      const content = push['content'];
      if (pendingGen !== null && push['jobId'] === pendingGen.jobId && typeof content === 'string' && content !== '') {
        pendingGen.content += content;
        post({ type: 'delta', text: content });
      }
      return;
    }
    case 'gen.done': {
      const job = pendingGen;
      if (job === null || push['jobId'] !== job.jobId) return;
      pendingGen = null;
      if (push['aborted'] === true) {
        // Stop was pressed: the agent checks its own stopped flag and ends.
        job.reject(new Error('cancelled'));
      } else {
        const content = typeof push['content'] === 'string' && push['content'] !== '' ? push['content'] : job.content;
        job.resolve(content);
      }
      return;
    }
    case 'gen.error': {
      const job = pendingGen;
      if (job === null || push['jobId'] !== job.jobId) return;
      pendingGen = null;
      job.reject(new Error(typeof push['message'] === 'string' ? push['message'] : 'generation failed'));
      return;
    }
    case 'asr.text': {
      if (typeof push['text'] === 'string') handleUtterance(push['text']);
      return;
    }
    case 'asr.hush': {
      // The service already cancelled generation and stopped speech; the mic
      // keeps listening. Nothing to add here.
      return;
    }
    case 'asr.level': {
      const level = push['level'];
      if (typeof level === 'number' && Number.isFinite(level)) post({ type: 'mic-level', level });
      return;
    }
    case 'asr.state': {
      if (typeof push['state'] === 'string') {
        status.micState = push['state'];
        if (push['state'].startsWith('Could not')) {
          status.micOn = false;
          status.error = push['state'];
        }
        pushStatus();
      }
      return;
    }
    case 'speech.start': {
      status.speaking = true;
      pushStatus();
      return;
    }
    case 'speech.end': {
      status.speaking = false;
      pushStatus();
      return;
    }
    case 'speech.error': {
      status.speaking = false;
      status.error = typeof push['message'] === 'string' ? push['message'] : 'speech failed';
      pushStatus();
      return;
    }
    default:
      return;
  }
}

// ------------------------------------------------------------- glue messages

function onHost(payload: unknown): void {
  const message = parseGlueMessage(payload);
  if (message === null) return;
  switch (message.kind) {
    case 'submit':
      void submit(message.text);
      return;
    case 'stop':
      agent.stop();
      return;
    case 'mic':
      void toggleMic(message.on, message.deviceId);
      return;
    case 'confirm':
      if (message.approve) confirm.approve();
      else confirm.reject();
      return;
    case 'load-model':
      void loadModel(message.modelId);
      return;
    case 'settings': {
      settings = parseSettings({ ...settings, ...message.patch });
      syncAgentSettings();
      post({ type: 'settings', settings });
      void persistSettings();
      return;
    }
    case 'chat-new': {
      const chat = newChat(Date.now());
      setChat(chat);
      currentChatId = chat.id;
      postChat();
      void persistChats();
      return;
    }
    case 'chat-open': {
      if (chats.some((chat) => chat.id === message.id)) {
        currentChatId = message.id;
        postChat();
      }
      return;
    }
    case 'chat-delete': {
      const index = chats.findIndex((chat) => chat.id === message.id);
      if (index === -1) return;
      chats.splice(index, 1);
      if (currentChatId === message.id) {
        currentChatId = chats[0]?.id ?? null;
        if (currentChatId === null) {
          const chat = newChat(Date.now());
          chats = [chat];
          currentChatId = chat.id;
        }
      }
      postChat();
      void persistChats();
      return;
    }
    case 'editor-dirty': {
      // main.ts relays Text Editor state here (shared EditorDirtyTracker);
      // the map read by the agent's editorDirty callback stays synchronous.
      if (message.dirty) dirtyPaths.set(message.path, true);
      else dirtyPaths.delete(message.path);
      return;
    }
    default:
      return;
  }
}

// ------------------------------------------------------------------- lifecycle

client.configure({
  onInit(_pid: number, _args?: Record<string, unknown>): void {
    // A restored window shows its chats and settings only: no model load, no
    // mic (plan §4.5). Both wait for an explicit user action.
    void loadState();
  },
  onHost,
  onPush(topic: string, payload: unknown): void {
    if (topic === 'ai') onAiPush(payload);
  },
  onKernelCall(method: string): unknown {
    // The kernel's liveness watchdog pings every non-exited process.
    if (method === 'sys.ping') return { ok: true };
    throw new Error(`assistant does not handle kernel call "${method}"`);
  },
  onSignal(signal: 'SIGTERM' | 'SIGKILL'): void {
    // Cooperative exit, like every other app: without it a close waits the
    // full 5 s kill grace before the kernel SIGKILLs the worker. The main
    // thread's AI service releases the mic and audio on process:exited.
    if (signal === 'SIGTERM') {
      void client.call('sys.exit', { code: 0 }).catch(() => {
        // The worker is terminated right after; a dropped reply is expected.
      });
    }
  },
});

client.markReady();
