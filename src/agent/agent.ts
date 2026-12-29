// The turn engine (docs/INTEGRATION_PLAN.md §4.1/§4.3). One utterance in, one
// spoken/panel reply out, over two stages: the deterministic parser (intents.ts)
// is tried first and needs no model; everything else falls through to the LLM,
// whose output is constrained to strict JSON, validated against the tool table,
// retried once, and never executed when it fails validation. Confirmation is
// the gate's business, not the model's — runTool asks it the same way for
// parser- and model-originated actions.
//
// The assistant worker (src/apps/assistant) owns the panel, the mic, the model
// loading and the chat persistence; this module is the pure-ish orchestration
// on top of a gateway, a confirm gate and an LLM bridge, so it is unit-testable
// without a browser.

import { parseIntent } from './intents';
import { runTool } from './tools';
import type { Intent, ThemeChoice, TetrisCommand, WindowAction } from './intents';
import type { ConfirmGate } from './confirm';
import type { ToolContext, ToolGateway, TurnState } from './tools';
import type { AiChatMessage } from '../kernel/syscalls';

/** The action log: every action lands here, capped at 64 KiB (plan §4.3). */
export const LOG_DIR = '/home/user/.assistant';
export const LOG_PATH = `${LOG_DIR}/log.txt`;
export const LOG_CAP_BYTES = 64 * 1024;

/** At most 5 tool steps per request (plan §4.3). */
export const MAX_STEPS = 5;

/**
 * Tool-selection defaults: low temperature, thinking off for the Qwen3 family
 * (plan §4.4). The keys are the ai.generate wire vocabulary — the ai service
 * maps `thinking` onto the loaded model's chat-template kwarg.
 */
export const DEFAULT_GEN_PARAMS: Readonly<Record<string, unknown>> = {
  temperature: 0.1,
  thinking: false,
};

/**
 * What the agent needs from the model, wrapped by the worker on top of
 * ai.generate: one call per step, resolving the final text, rejecting on
 * gen.error or cancel.
 */
export interface LlmBridge {
  /** True when a model is loaded and can generate. */
  loaded(): boolean;
  generate(messages: AiChatMessage[], params?: Record<string, unknown>): Promise<string>;
  cancel(): void;
}

export interface AgentOptions {
  gateway: ToolGateway;
  confirm: ConfirmGate;
  /** Omitted (or loaded() false) → the parser-only degraded path. */
  llm?: LlmBridge;
  /** Prior turns for the fallback; the worker owns chat persistence. */
  history?: () => AiChatMessage[];
  /** Generation params overriding DEFAULT_GEN_PARAMS (settings panel). */
  genParams?: Record<string, unknown>;
  /** System prompt override; undefined keeps SYSTEM_PROMPT (settings panel). */
  systemPrompt?: string;
  /** True when an open Text Editor has unsaved changes at `path` (plan §4.3). */
  editorDirty?: (path: string) => boolean;
  /** One line per recorded action, for the panel log. */
  onAction?: (line: string) => void;
  now?: () => number;
}

export interface TurnResult {
  /** The reply: spoken (short) and shown in the transcript. */
  say: string;
  /** Set when the user declined a confirmation or nothing could be done. */
  declined: boolean;
  /** Tool steps the turn took. */
  steps: number;
}

export interface Agent {
  /** Session turn state: lastFile survives turns, sawRead resets each turn. */
  state: TurnState;
  busy(): boolean;
  /** Stop halts the loop (plan §4.3): cancels generation, ends after the step. */
  stop(): void;
  handle(text: string): Promise<TurnResult>;
}

// Exported for the eval harness (scripts/eval-agent), which drives the same
// prompt, fallback-request builder and validator the turn engine uses.
export const SYSTEM_PROMPT = [
  'You are Nova, the assistant of NovaOS, a small browser-based operating system.',
  'Answer in one short sentence. Never read file lists or contents aloud unless asked.',
  '',
  'To do something, reply with ONLY one JSON object — nothing before or after it,',
  'no code fences, no trailing text:',
  '{"tool": "<name>", "args": {...}, "say": "<one short sentence>"}',
  '',
  'Tools:',
  'open_anything {target} — open an app or a file',
  'list_apps {} — list installed apps',
  'window {target, action} — action: focus, minimize, maximize, restore, close, snapLeft, snapRight',
  'list_files {path?} — list a folder',
  'read_file {target} — read a file',
  'find_file {name, in?} — find a file by name',
  'make_dir {name, in?} — create a folder',
  'create_file {name, content?} — create a text file',
  'overwrite_file {target, content} — replace a file',
  'append_file {target, content} — add text to a file',
  'move {from, to} — move a file',
  'copy {from, to} — copy a file',
  'trash {target} — move a file to the trash',
  'set_theme {theme} — system, light or dark',
  'set_wallpaper {name} — grid, dusk, dawn or meadow',
  'processes {} — list running processes',
  'kill_process {target} — close a process',
  'calculate {expr} — maths, e.g. "17 * 23"',
  'tetris {command, mode?} — start, pause, resume, mute or unmute; mode: marathon, sprint, ultra, zen',
  'hush {} — stop talking',
  '',
  'Rules:',
  '- window actions (minimize, maximize, restore, close, focus, snap) use "window", never kill_process.',
  '- deleting a file uses "trash"; "be quiet", "stop talking", "stop the noise" use "hush".',
  '- "ls" or "what is in ..." uses "list_files"; "what apps are installed" uses "list_apps".',
  '- "tetris" always needs a command (start, pause, resume, mute, unmute).',
  '- To just talk, use {"tool": "reply", "args": {}, "say": "..."}.',
  '- If you cannot do something, reply saying so. Never invent results.',
  '',
  'Examples:',
  'open the calculator -> {"tool": "open_anything", "args": {"target": "calculator"}, "say": "Opening the calculator."}',
  'minimize the calculator -> {"tool": "window", "args": {"target": "calculator", "action": "minimize"}, "say": "Minimizing the calculator."}',
  'delete the note -> {"tool": "trash", "args": {"target": "note"}, "say": "Deleting the note."}',
  'be quiet -> {"tool": "hush", "args": {}, "say": "Quiet."}',
  'what does the note say -> {"tool": "read_file", "args": {"target": "note"}, "say": "Reading the note."}',
  'append to the note saying done -> {"tool": "append_file", "args": {"target": "note", "content": "done"}, "say": "Appending."}',
  'hello there -> {"tool": "reply", "args": {}, "say": "Hello!"}',
].join('\n');

export const RETRY_PROMPT =
  'That was not valid JSON. Reply again with ONLY the JSON object — no other text, nothing before or after.';

// ---------------------------------------------------------------- validation

/**
 * Extract the first complete, balanced `{...}` object from text that may carry
 * junk around it (small models append `, "say": ...` fragments or stray dots).
 * String literals and escapes are tracked, so braces inside strings do not
 * confuse the scan. Returns null when there is no balanced object to take —
 * the extracted text still has to be valid JSON and pass tool validation.
 */
function firstJsonObject(text: string): string | null {
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      if (inString) escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function strictJson(text: string): unknown {
  // Tolerate code fences (small models add them constantly) and junk around
  // the object; anything that is not one parseable JSON object fails.
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced?.[1] ?? text).trim();
  try {
    return JSON.parse(candidate);
  } catch {
    const extracted = firstJsonObject(candidate);
    if (extracted === null) throw new SyntaxError('no JSON object found');
    return JSON.parse(extracted);
  }
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  if (typeof value !== 'string') return undefined;
  return allowed.find((option) => option === value);
}

const WINDOW_ACTIONS: readonly WindowAction[] = ['focus', 'minimize', 'maximize', 'restore', 'close', 'snapLeft', 'snapRight'];
const TETRIS_COMMANDS: readonly TetrisCommand[] = ['start', 'pause', 'resume', 'mute', 'unmute'];
const THEMES: readonly ThemeChoice[] = ['system', 'light', 'dark'];

/**
 * Validate a model action against the tool table. Anything the model invents
 * — unknown tool names, missing or wrongly typed args — fails validation and
 * is never executed (plan §4.1).
 */
function actionToIntent(tool: string, args: Record<string, unknown>): Intent | null {
  switch (tool) {
    case 'open_anything': {
      const target = str(args.target);
      return target === undefined ? null : { tool: 'open_anything', target };
    }
    case 'list_apps':
      return { tool: 'list_apps' };
    case 'window': {
      const target = str(args.target);
      const action = oneOf(args.action, WINDOW_ACTIONS);
      return target === undefined || action === undefined ? null : { tool: 'window', target, action };
    }
    case 'list_files': {
      const path = str(args.path);
      return path === undefined ? { tool: 'list_files' } : { tool: 'list_files', path };
    }
    case 'read_file': {
      const target = str(args.target);
      return target === undefined ? null : { tool: 'read_file', target };
    }
    case 'find_file': {
      const name = str(args.name);
      const where = str(args.in);
      return name === undefined ? null : { tool: 'find_file', name, ...(where !== undefined ? { in: where } : {}) };
    }
    case 'make_dir': {
      const name = str(args.name);
      const where = str(args.in);
      return name === undefined ? null : { tool: 'make_dir', name, ...(where !== undefined ? { in: where } : {}) };
    }
    case 'create_file': {
      const name = str(args.name);
      const content = str(args.content);
      return name === undefined ? null : { tool: 'create_file', name, ...(content !== undefined ? { content } : {}) };
    }
    case 'overwrite_file': {
      const target = str(args.target);
      const content = typeof args.content === 'string' ? args.content : undefined;
      return target === undefined || content === undefined ? null : { tool: 'overwrite_file', target, content };
    }
    case 'append_file': {
      const target = str(args.target);
      const content = typeof args.content === 'string' ? args.content : undefined;
      return target === undefined || content === undefined ? null : { tool: 'append_file', target, content };
    }
    case 'move': {
      const from = str(args.from);
      const to = str(args.to);
      return from === undefined || to === undefined ? null : { tool: 'move', from, to };
    }
    case 'copy': {
      const from = str(args.from);
      const to = str(args.to);
      return from === undefined || to === undefined ? null : { tool: 'copy', from, to };
    }
    case 'trash': {
      const target = str(args.target);
      return target === undefined ? null : { tool: 'trash', target };
    }
    case 'set_theme': {
      const theme = oneOf(args.theme, THEMES);
      return theme === undefined ? null : { tool: 'set_theme', theme };
    }
    case 'set_wallpaper': {
      const name = str(args.name);
      return name === undefined ? null : { tool: 'set_wallpaper', name };
    }
    case 'processes':
      return { tool: 'processes' };
    case 'kill_process': {
      const target = str(args.target);
      return target === undefined ? null : { tool: 'kill_process', target };
    }
    case 'calculate': {
      const expr = str(args.expr);
      return expr === undefined ? null : { tool: 'calculate', expr };
    }
    case 'tetris': {
      const command = oneOf(args.command, TETRIS_COMMANDS);
      const mode = str(args.mode);
      return command === undefined ? null : { tool: 'tetris', command, ...(mode !== undefined ? { mode } : {}) };
    }
    case 'hush':
      return { tool: 'hush' };
    default:
      return null;
  }
}

export type Interpretation = { kind: 'reply'; say: string } | { kind: 'tool'; intent: Intent };

/** Strict parse + validate of one model response; null on any failure. */
export function interpret(raw: string): Interpretation | null {
  let value: unknown;
  try {
    value = strictJson(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const entry = value as { tool?: unknown; args?: unknown; say?: unknown };
  if (typeof entry.tool !== 'string') return null;
  const args =
    typeof entry.args === 'object' && entry.args !== null && !Array.isArray(entry.args)
      ? (entry.args as Record<string, unknown>)
      : {};
  if (entry.tool === 'reply') {
    const say = str(entry.say);
    return say === undefined ? null : { kind: 'reply', say };
  }
  const intent = actionToIntent(entry.tool, args);
  return intent === null ? null : { kind: 'tool', intent };
}

// -------------------------------------------------------------------- agent

export function createAgent(options: AgentOptions): Agent {
  const state: TurnState = { lastFile: null, sawRead: false };
  const now = options.now ?? (() => Date.now());
  const ctx: ToolContext = {
    gateway: options.gateway,
    confirm: (request) => options.confirm.ask(request),
    state,
    ...(options.editorDirty !== undefined ? { editorDirty: options.editorDirty } : {}),
  };

  let active = false;
  let stopped = false;
  let dirReady = false;
  const encoder = new TextEncoder();

  /** Append one timestamped line to the panel log and the capped file. */
  async function record(line: string): Promise<string> {
    const stamped = `[${new Date(now()).toISOString()}] ${line}`;
    options.onAction?.(stamped);
    try {
      if (!dirReady) {
        await options.gateway.call('fs.mkdir', { path: LOG_DIR, recursive: true });
        dirReady = true;
      }
      let size = 0;
      try {
        const meta = (await options.gateway.call('fs.stat', { path: LOG_PATH })) as { size?: unknown };
        if (typeof meta.size === 'number') size = meta.size;
      } catch {
        size = 0; // missing file: append creates it
      }
      const bytes = encoder.encode(`${stamped}\n`);
      if (size + bytes.length > LOG_CAP_BYTES) {
        // Keep the tail (roughly half the cap) so recent history survives.
        const reply = (await options.gateway.call('fs.read', { path: LOG_PATH })) as { data?: unknown };
        if (reply.data instanceof Uint8Array) {
          const keep = reply.data.slice(Math.max(0, reply.data.length - Math.floor(LOG_CAP_BYTES / 2)));
          await options.gateway.call('fs.write', { path: LOG_PATH, data: keep });
        }
      }
      await options.gateway.call('fs.append', { path: LOG_PATH, data: bytes });
    } catch {
      // Logging must never break the turn.
    }
    return stamped;
  }

  /** Run one intent through the tool table and record the outcome. */
  async function execute(intent: Intent): Promise<{ say: string; declined: boolean }> {
    const outcome = await runTool(intent, ctx);
    await record(outcome.log);
    return { say: outcome.say, declined: outcome.declined === true };
  }

  /** The LLM fallback loop: generate → strict parse → validate → execute. */
  async function runLlmLoop(text: string, llm: LlmBridge): Promise<TurnResult> {
    const params = { ...DEFAULT_GEN_PARAMS, ...options.genParams };
    const messages: AiChatMessage[] = [
      { role: 'system', content: options.systemPrompt ?? SYSTEM_PROMPT },
      ...(options.history?.() ?? []),
      { role: 'user', content: text },
    ];
    for (let step = 1; step <= MAX_STEPS; step++) {
      if (stopped) return stoppedResult(step);
      let interpretation: Interpretation | null = null;
      let raw = '';
      for (let attempt = 0; attempt < 2; attempt++) {
        if (stopped) return stoppedResult(step);
        try {
          raw = await llm.generate(messages, params);
        } catch {
          if (stopped) return stoppedResult(step);
          await record('llm error');
          return { say: 'The model could not answer. I could not do that.', declined: false, steps: step };
        }
        // A cancel can resolve as well as reject; either way Stop ends it.
        if (stopped) return stoppedResult(step);
        interpretation = interpret(raw);
        if (interpretation !== null) break;
        if (attempt === 0) {
          // One retry (plan §4.1): show the model its own broken output and
          // ask for JSON again.
          messages.push({ role: 'assistant', content: raw });
          messages.push({ role: 'user', content: RETRY_PROMPT });
        }
      }
      if (interpretation === null) {
        await record(`llm output failed validation: ${raw.slice(0, 160)}`);
        return { say: "I couldn't do that.", declined: false, steps: step };
      }
      if (interpretation.kind === 'reply') {
        await record(`reply: ${interpretation.say}`);
        return { say: interpretation.say, declined: false, steps: step };
      }
      const intent = interpretation.intent;
      const result = await execute(intent);
      if (stopped) return stoppedResult(step);
      // Feed the outcome back so the model can finish or follow up; a decline
      // or the safety stop ends the turn — nothing more should run.
      if (result.declined || intent.tool === 'hush') return { ...result, steps: step };
      messages.push({ role: 'assistant', content: raw });
      messages.push({
        role: 'user',
        content: `RESULT of ${intent.tool}: ${result.say}. Continue if needed, or reply.`,
      });
    }
    await record('llm step limit reached');
    return { say: 'I could not finish that in five steps.', declined: false, steps: MAX_STEPS };
  }

  function stoppedResult(step: number): TurnResult {
    return { say: 'Stopped.', declined: false, steps: step };
  }

  return {
    state,
    busy(): boolean {
      return active;
    },
    stop(): void {
      if (!active) return;
      stopped = true;
      options.llm?.cancel();
    },
    async handle(text: string): Promise<TurnResult> {
      const trimmed = text.trim();
      if (trimmed === '') return { say: '', declined: false, steps: 0 };
      if (active) return { say: 'I am still working on the last request.', declined: false, steps: 0 };
      active = true;
      stopped = false;
      // sawRead is per turn (§4.3); lastFile survives the whole session.
      state.sawRead = false;
      try {
        await record(`you: ${trimmed}`);
        const parsed = parseIntent(trimmed);
        if (parsed !== null) {
          const result = await execute(parsed);
          return { ...result, steps: 1 };
        }
        const llm = options.llm;
        if (llm === undefined || !llm.loaded()) {
          // The degraded path (plan §4.4): commands still work through the
          // parser; open-ended questions get an honest answer.
          const say = 'I could not do that without a language model. Commands like open the calculator still work.';
          await record('no model loaded');
          return { say, declined: false, steps: 0 };
        }
        return await runLlmLoop(trimmed, llm);
      } finally {
        active = false;
      }
    },
  };
}
