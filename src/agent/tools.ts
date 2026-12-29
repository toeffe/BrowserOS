// Tool table and handlers (docs/INTEGRATION_PLAN.md §4.2). One entry per tool
// the assistant can run; the deterministic parser (intents.ts) hands raw names
// here and resolution against the live app list, window list, process table,
// turn state and filesystem happens in this module.
//
// Risk rules (plan §4.2, authoritative):
//   - safe: open_app/list_apps/list_files/read_file/find_file/set_theme/
//     set_wallpaper/calculate/tetris/processes, window actions except close,
//     make_dir, create_file on a NEW path, copy onto a NEW path.
//   - confirm: anything that replaces or moves data (overwrite_file onto an
//     existing file, move, copy onto an existing target, append onto a file an
//     open editor has unsaved changes to), trash, kill_process, window close.
//   - After read_file in a turn, every non-read action confirms too (§4.3):
//     file contents are untrusted, so a poisoned note cannot trigger a write
//     without the user seeing the action first.
//
// There is deliberately no permanent-delete tool (plan §4.2): deletion goes
// through fs.trash, and no tool touches storage.admin.

import { evaluate, formatResult } from '../apps/calculator/eval';
import { basename, joinPath, normalizePath } from '../fs/paths';
import { SyscallError } from '../kernel/errors';
import { WALLPAPERS } from '../ui/appearance';
import { APP_ALIASES } from './intents';
import type { Intent } from './intents';
import type { ConfirmRequest } from './confirm';

/** Where spoken file names without a path resolve (the assistant's home). */
export const HOME = '/home/user';

/** The slice of the syscall client a tool needs (see kernel/client.ts). */
export interface ToolGateway {
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  post(message: { kind: 'app'; payload: unknown }): void;
  pid(): number;
}

/**
 * State the agent carries across a turn. `lastFile` survives the whole session
 * ("open that note" after "create a note saying buy milk"); `sawRead` resets
 * per turn and drives the §4.3 escalation.
 */
export interface TurnState {
  lastFile: string | null;
  sawRead: boolean;
}

export type ConfirmFn = (request: ConfirmRequest) => Promise<boolean>;

export interface ToolContext {
  gateway: ToolGateway;
  confirm: ConfirmFn;
  state: TurnState;
  /** True when an open Text Editor has unsaved changes at `path` (plan §4.3). */
  editorDirty?: (path: string) => boolean;
}

export interface ToolOutcome {
  /** Short result: transcript line, spoken when the assistant speaks. */
  say: string;
  /** One line for the panel log and /home/user/.assistant/log.txt. */
  log: string;
  /** Set when the action was declined or nothing could be done. */
  declined?: boolean;
}

/** What a tool intends to do, and whether it must confirm first. */
interface ToolPlan {
  /** Exact action text for the confirm panel and the log. */
  action: string;
  /** True when the action replaces or moves data (plan §4.2). */
  confirm: boolean;
  /** Spoken decline fragment: "OK, I didn't <declineVerb>." */
  declineVerb: string;
  /** Optional warning line shown under the action in the panel. */
  warning?: string;
  run(): Promise<ToolOutcome>;
}

/**
 * Tools that only read or answer. Everything else confirms after a read_file
 * in the same turn (§4.3 escalation). `hush` is here because a safety stop
 * must never be gated behind a confirmation.
 */
const READ_ONLY_TOOLS: ReadonlySet<Intent['tool']> = new Set([
  'read_file',
  'list_files',
  'find_file',
  'list_apps',
  'processes',
  'calculate',
  'hush',
]);

const TETRIS_MODES: readonly string[] = ['marathon', 'sprint', 'ultra', 'zen'];

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// ----------------------------------------------------------------- helpers

function outcome(say: string, log: string, declined = false): ToolOutcome {
  return { say, log, ...(declined ? { declined: true } : {}) };
}

/** User-friendly text for a failed syscall or lookup. */
function describeError(error: unknown): string {
  if (error instanceof SyscallError) {
    switch (error.code) {
      case 'ENOENT':
        return "I couldn't find that.";
      case 'EEXIST':
        return 'That already exists.';
      case 'EISDIR':
        return "That's a directory, not a file.";
      case 'ENOTDIR':
        return 'Part of that path is not a directory.';
      case 'ENOSPC':
        return 'The file system is full.';
      case 'EPERM':
        return 'I do not have permission to do that.';
      case 'ESRCH':
        return 'I cannot find that process.';
      default:
        return error.message;
    }
  }
  return error instanceof Error ? error.message : 'Something went wrong.';
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** "that note" resolves like "the note": demonstratives add no meaning. */
function stripDemonstratives(text: string): string {
  return text.replace(/^(?:that|this|it)\s+/i, '').trim();
}

/** Sanitize a spoken name into a usable file/folder name. */
function sanitizeName(name: string): string {
  const cleaned = name.replace(/[/\\]/g, '-').replace(/\s+/g, ' ').trim();
  return cleaned === '' ? 'untitled' : cleaned;
}

/** A file name gets a .txt default: these are all text files. */
function fileNameWithDefault(name: string): string {
  const cleaned = sanitizeName(name);
  return cleaned.includes('.') ? cleaned : `${cleaned}.txt`;
}

interface FileStat {
  type: 'file' | 'dir';
  size: number;
}

async function stat(gateway: ToolGateway, path: string): Promise<FileStat | null> {
  try {
    const reply = await gateway.call('fs.stat', { path });
    if (typeof reply === 'object' && reply !== null) {
      const meta = reply as { type?: unknown; size?: unknown };
      if (meta.type === 'file' || meta.type === 'dir') {
        return { type: meta.type, size: typeof meta.size === 'number' ? meta.size : 0 };
      }
    }
    return null;
  } catch {
    return null;
  }
}

interface Entry {
  name: string;
  type: 'file' | 'dir';
  size: number;
}

function parseEntries(reply: unknown): Entry[] {
  if (typeof reply !== 'object' || reply === null) return [];
  const entries = (reply as { entries?: unknown }).entries;
  if (!Array.isArray(entries)) return [];
  const parsed: Entry[] = [];
  for (const raw of entries) {
    if (typeof raw !== 'object' || raw === null) continue;
    const entry = raw as { name?: unknown; type?: unknown; size?: unknown };
    if (typeof entry.name !== 'string' || (entry.type !== 'file' && entry.type !== 'dir')) continue;
    parsed.push({ name: entry.name, type: entry.type, size: typeof entry.size === 'number' ? entry.size : 0 });
  }
  return parsed;
}

async function readdir(gateway: ToolGateway, path: string): Promise<Entry[] | null> {
  try {
    return parseEntries(await gateway.call('fs.readdir', { path }));
  } catch {
    return null;
  }
}

/**
 * Resolve a spoken name to an existing file: absolute path, then lastFile,
 * then /home/user/<name>, then a depth-limited search of the home tree. A
 * demonstrative lead-in ("that note") falls back to lastFile when nothing
 * matches by name — "that" refers to the file just discussed.
 */
async function resolveExisting(raw: string, ctx: ToolContext): Promise<string | null> {
  const text = stripDemonstratives(raw.trim());
  if (text === '') return null;
  if (text.startsWith('/')) {
    const abs = normalizePath(text);
    return (await stat(ctx.gateway, abs)) !== null ? abs : null;
  }
  const last = ctx.state.lastFile;
  if (last !== null && basename(last).toLowerCase() === text.toLowerCase()) return last;
  const direct = joinPath(HOME, text);
  if ((await stat(ctx.gateway, direct)) !== null) return direct;
  const matches = await searchHome(ctx.gateway, text, 1);
  if (matches.length > 0) return matches[0] ?? null;
  const demonstrative = /^(?:that|this|it)\s+/i.test(raw.trim());
  return demonstrative ? last : null;
}

/**
 * Depth-limited name search under /home/user (dot entries skipped). Exact
 * basename matches come first; then contains-matches, in readdir order sorted
 * for determinism.
 */
async function searchHome(gateway: ToolGateway, needle: string, limit: number): Promise<string[]> {
  const lower = needle.toLowerCase();
  const matches: string[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    if (matches.length >= limit) return;
    const entries = await readdir(gateway, dir);
    if (entries === null) return;
    const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of sorted) {
      if (matches.length >= limit) return;
      if (entry.name.startsWith('.')) continue;
      const full = joinPath(dir, entry.name);
      if (entry.name.toLowerCase() === lower) matches.unshift(full);
      else if (entry.name.toLowerCase().includes(lower)) matches.push(full);
      if (entry.type === 'dir' && depth < 4) await walk(full, depth + 1);
    }
  }

  await walk(HOME, 1);
  return matches;
}

/** Resolve a directory argument (for list_files/find_file/make_dir `in`). */
function resolveDir(raw: string): string {
  const text = stripDemonstratives(raw.trim());
  if (text.startsWith('/')) return normalizePath(text);
  return joinPath(HOME, text);
}

interface AppMatch {
  appId: string;
  label: string;
}

/** Resolve a spoken target to a live app id, validated against ui.apps. */
async function resolveApp(target: string, gateway: ToolGateway): Promise<AppMatch | null> {
  const text = stripDemonstratives(target.trim().toLowerCase());
  if (text === '') return null;
  let apps: string[] = [];
  try {
    const reply = await gateway.call('ui.apps', {});
    if (typeof reply === 'object' && reply !== null && Array.isArray((reply as { apps?: unknown }).apps)) {
      apps = (reply as { apps: unknown[] }).apps.filter((a): a is string => typeof a === 'string');
    }
  } catch {
    return null;
  }
  if (apps.includes(text)) return { appId: text, label: text };
  for (const [appId, aliases] of Object.entries(APP_ALIASES)) {
    if (!apps.includes(appId)) continue;
    if (aliases.includes(text)) return { appId, label: appId };
  }
  // Prefix match as a last resort ("term" -> terminal), long enough to be safe.
  if (text.length >= 3) {
    for (const [appId, aliases] of Object.entries(APP_ALIASES)) {
      if (!apps.includes(appId)) continue;
      if ([appId, ...aliases].some((name) => name.startsWith(text))) return { appId, label: appId };
    }
  }
  return null;
}

interface WindowMatch {
  pid: number;
  appId: string;
  title: string;
}

async function listWindows(gateway: ToolGateway): Promise<WindowMatch[]> {
  try {
    const reply = await gateway.call('ui.windows', {});
    if (typeof reply !== 'object' || reply === null) return [];
    const windows = (reply as { windows?: unknown }).windows;
    if (!Array.isArray(windows)) return [];
    const parsed: WindowMatch[] = [];
    for (const raw of windows) {
      if (typeof raw !== 'object' || raw === null) continue;
      const w = raw as { pid?: unknown; appId?: unknown; title?: unknown };
      if (typeof w.pid !== 'number' || typeof w.appId !== 'string') continue;
      parsed.push({ pid: w.pid, appId: w.appId, title: typeof w.title === 'string' ? w.title : w.appId });
    }
    return parsed;
  } catch {
    return [];
  }
}

/** Resolve a spoken window target to a live window: app alias, then title. */
async function resolveWindow(target: string, gateway: ToolGateway): Promise<WindowMatch | null> {
  const text = stripDemonstratives(target.trim().toLowerCase());
  if (text === '') return null;
  const windows = await listWindows(gateway);
  const app = await resolveApp(text, gateway);
  if (app !== null) {
    const hit = windows.find((w) => w.appId === app.appId);
    if (hit !== undefined) return hit;
  }
  return windows.find((w) => w.title.toLowerCase().includes(text) || w.appId === text) ?? null;
}

interface ProcessMatch {
  pid: number;
  name: string;
}

async function listProcesses(gateway: ToolGateway): Promise<ProcessMatch[]> {
  try {
    const reply = await gateway.call('proc.ps', {});
    if (typeof reply !== 'object' || reply === null) return [];
    const processes = (reply as { processes?: unknown }).processes;
    if (!Array.isArray(processes)) return [];
    const parsed: ProcessMatch[] = [];
    for (const raw of processes) {
      if (typeof raw !== 'object' || raw === null) continue;
      const p = raw as { pid?: unknown; name?: unknown; state?: unknown };
      if (typeof p.pid !== 'number' || typeof p.name !== 'string') continue;
      if (p.state === 'exited') continue;
      parsed.push({ pid: p.pid, name: p.name });
    }
    return parsed;
  } catch {
    return [];
  }
}

/** Resolve a spoken process target: a pid number, an app alias, or a name. */
async function resolveProcess(target: string, gateway: ToolGateway): Promise<ProcessMatch | null> {
  const text = stripDemonstratives(target.trim().toLowerCase());
  if (text === '') return null;
  const processes = await listProcesses(gateway);
  if (/^\d+$/.test(text)) {
    const pid = Number(text);
    return processes.find((p) => p.pid === pid) ?? null;
  }
  const app = await resolveApp(text, gateway);
  if (app !== null) {
    const hit = processes.find((p) => p.name.toLowerCase() === app.appId || p.name.toLowerCase() === app.label);
    if (hit !== undefined) return hit;
  }
  return processes.find((p) => p.name.toLowerCase().includes(text)) ?? null;
}

/** Decode an fs.read reply's data into text. */
function readText(reply: unknown): string | null {
  if (typeof reply !== 'object' || reply === null) return null;
  const data = (reply as { data?: unknown }).data;
  if (data instanceof Uint8Array) return decoder.decode(data);
  if (typeof data === 'string') return data;
  return null;
}

/** The unsaved-changes warning for a write target, when it applies. */
function dirtyWarning(ctx: ToolContext, path: string): string | undefined {
  return ctx.editorDirty?.(path) === true
    ? 'The Text Editor has unsaved changes to this file — saving there would overwrite what is written now.'
    : undefined;
}

// ------------------------------------------------------------------ plans

/** open_anything: a live app first, then a file (editor or image viewer). */
function openAppPlan(app: AppMatch, ctx: ToolContext): ToolPlan {
  return {
    action: `Open ${app.appId}`,
    confirm: false,
    declineVerb: `open ${app.label}`,
    run: async () => {
      await ctx.gateway.call('ui.open', { appId: app.appId });
      return outcome(`Opening ${app.label}.`, `open ${app.appId}`);
    },
  };
}

async function planOpen(intent: Extract<Intent, { tool: 'open_anything' }>, ctx: ToolContext): Promise<ToolPlan> {
  // A demonstrative ("that note") points at something just discussed, not at
  // an app: resolve files first in that case.
  const demonstrative = /^(?:that|this|it)\s+/i.test(intent.target.trim());
  const app = demonstrative ? null : await resolveApp(intent.target, ctx.gateway);
  if (app !== null) return openAppPlan(app, ctx);
  const path = await resolveExisting(intent.target, ctx);
  if (path === null) {
    if (demonstrative) {
      const fallback = await resolveApp(intent.target, ctx.gateway);
      if (fallback !== null) return openAppPlan(fallback, ctx);
    }
    const label = stripDemonstratives(intent.target.trim());
    return {
      action: `Open ${label}`,
      confirm: false,
      declineVerb: `open ${label}`,
      run: async () =>
        outcome(
          `I couldn't find "${label}". Say "list apps" to see what is installed.`,
          `open ${label}: not found`,
          true,
        ),
    };
  }
  const isSvg = path.toLowerCase().endsWith('.svg');
  const viewer = isSvg ? 'imageviewer' : 'editor';
  return {
    action: `Open ${path} in ${viewer}`,
    confirm: false,
    declineVerb: `open ${basename(path)}`,
    run: async () => {
      await ctx.gateway.call('ui.open', { appId: viewer, args: { path } });
      ctx.state.lastFile = path;
      return outcome(`Opening ${basename(path)}.`, `open ${path} (${viewer})`);
    },
  };
}

async function planListApps(_intent: Intent, ctx: ToolContext): Promise<ToolPlan> {
  return {
    action: 'List apps',
    confirm: false,
    declineVerb: 'list apps',
    run: async () => {
      let apps: string[] = [];
      try {
        const reply = await ctx.gateway.call('ui.apps', {});
        if (typeof reply === 'object' && reply !== null && Array.isArray((reply as { apps?: unknown }).apps)) {
          apps = (reply as { apps: unknown[] }).apps.filter((a): a is string => typeof a === 'string');
        }
      } catch {
        apps = [];
      }
      if (apps.length === 0) return outcome('I could not list the apps.', 'list apps: failed', true);
      return outcome(`Installed apps: ${apps.join(', ')}.`, `list apps: ${apps.join(', ')}`);
    },
  };
}

const WINDOW_SAYS: Record<string, (title: string) => string> = {
  focus: (title) => `Switched to ${title}.`,
  minimize: (title) => `Minimized ${title}.`,
  maximize: (title) => `Maximized ${title}.`,
  restore: (title) => `Restored ${title}.`,
  snapLeft: (title) => `Snapped ${title} to the left.`,
  snapRight: (title) => `Snapped ${title} to the right.`,
};

async function planWindow(intent: Extract<Intent, { tool: 'window' }>, ctx: ToolContext): Promise<ToolPlan> {
  const match = await resolveWindow(intent.target, ctx.gateway);
  if (match === null) {
    return {
      action: `${intent.action} ${intent.target}`,
      confirm: false,
      declineVerb: `${intent.action} ${intent.target}`,
      run: async () =>
        outcome(`I don't see a window called "${intent.target}".`, `window ${intent.action} ${intent.target}: not found`, true),
    };
  }
  const closing = intent.action === 'close';
  return {
    action: closing ? `Close ${match.title}` : `${intent.action} ${match.title}`,
    // Plan §4.2: every window action is safe except close, which confirms.
    confirm: closing,
    declineVerb: closing ? `close ${match.title}` : `${intent.action} ${match.title}`,
    run: async () => {
      await ctx.gateway.call('ui.window', { pid: match.pid, action: intent.action });
      const say = closing ? `Closed ${match.title}.` : (WINDOW_SAYS[intent.action]?.(match.title) ?? `Done.`);
      return outcome(say, `window ${intent.action} ${match.appId} (pid ${String(match.pid)})`);
    },
  };
}

async function planListFiles(intent: Extract<Intent, { tool: 'list_files' }>, ctx: ToolContext): Promise<ToolPlan> {
  let dir = HOME;
  if (intent.path !== undefined) {
    const raw = stripDemonstratives(intent.path.trim());
    const resolved = raw.startsWith('/') ? normalizePath(raw) : joinPath(HOME, raw);
    const meta = await stat(ctx.gateway, resolved);
    if (meta === null) {
      return {
        action: `List ${resolved}`,
        confirm: false,
        declineVerb: `list ${raw}`,
        run: async () => outcome(`I couldn't find "${raw}".`, `list_files ${raw}: not found`, true),
      };
    }
    if (meta.type !== 'dir') {
      return {
        action: `List ${resolved}`,
        confirm: false,
        declineVerb: `list ${raw}`,
        run: async () => outcome(`"${basename(resolved)}" is a file, not a folder.`, `list_files ${resolved}: is a file`, true),
      };
    }
    dir = resolved;
  }
  return {
    action: `List files in ${dir}`,
    confirm: false,
    declineVerb: 'list files',
    run: async () => {
      const entries = await readdir(ctx.gateway, dir);
      if (entries === null) return outcome(`I couldn't open ${dir}.`, `list_files ${dir}: failed`, true);
      if (entries.length === 0) return outcome(`${dir} is empty.`, `list_files ${dir}: empty`);
      const shown = entries.slice(0, 30);
      const listed = shown
        .map((entry) => (entry.type === 'dir' ? `${entry.name}/` : `${entry.name} (${formatBytes(entry.size)})`))
        .join(', ');
      const more = entries.length > shown.length ? `, and ${String(entries.length - shown.length)} more` : '';
      return outcome(`In ${dir}: ${listed}${more}.`, `list_files ${dir}: ${String(entries.length)} entries`);
    },
  };
}

const READ_CAP = 2000;

async function planReadFile(intent: Extract<Intent, { tool: 'read_file' }>, ctx: ToolContext): Promise<ToolPlan> {
  const path = await resolveExisting(intent.target, ctx);
  if (path === null) {
    return {
      action: `Read ${intent.target}`,
      confirm: false,
      declineVerb: `read ${intent.target}`,
      run: async () => outcome(`I couldn't find "${intent.target}".`, `read_file ${intent.target}: not found`, true),
    };
  }
  return {
    action: `Read ${path}`,
    confirm: false,
    declineVerb: `read ${basename(path)}`,
    run: async () => {
      const reply = await ctx.gateway.call('fs.read', { path });
      const text = readText(reply);
      if (text === null) return outcome(`I couldn't read ${path}.`, `read_file ${path}: failed`, true);
      // Reading sets the turn state: lastFile for "open that note", sawRead so
      // every non-read action in this turn confirms from now on (§4.3).
      ctx.state.lastFile = path;
      ctx.state.sawRead = true;
      const shown = text.length > READ_CAP ? `${text.slice(0, READ_CAP)}… (truncated)` : text;
      return {
        say: shown === '' ? `${basename(path)} is empty.` : shown,
        log: `read ${path} (${String(text.length)} chars)`,
      };
    },
  };
}

async function planFindFile(intent: Extract<Intent, { tool: 'find_file' }>, ctx: ToolContext): Promise<ToolPlan> {
  const base = intent.in === undefined ? HOME : resolveDir(intent.in);
  const needle = intent.name.toLowerCase();
  return {
    action: `Find ${intent.name}`,
    confirm: false,
    declineVerb: `find ${intent.name}`,
    run: async () => {
      if ((await stat(ctx.gateway, base)) === null) {
        return outcome(`I couldn't find the folder "${intent.in ?? HOME}".`, `find_file ${intent.name}: no base`, true);
      }
      const found: string[] = [];
      async function walk(dir: string, depth: number): Promise<void> {
        if (found.length >= 10) return;
        const entries = await readdir(ctx.gateway, dir);
        if (entries === null) return;
        const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of sorted) {
          if (found.length >= 10) return;
          if (entry.name.startsWith('.')) continue;
          const full = joinPath(dir, entry.name);
          if (entry.name.toLowerCase().includes(needle)) found.push(full);
          if (entry.type === 'dir' && depth < 4) await walk(full, depth + 1);
        }
      }
      await walk(base, 1);
      if (found.length === 0) return outcome(`I couldn't find "${intent.name}".`, `find_file ${intent.name}: none`, true);
      return outcome(`Found: ${found.join(', ')}.`, `find_file ${intent.name}: ${String(found.length)} matches`);
    },
  };
}

async function planMakeDir(intent: Extract<Intent, { tool: 'make_dir' }>, ctx: ToolContext): Promise<ToolPlan> {
  const base = intent.in === undefined ? HOME : resolveDir(intent.in);
  const full = joinPath(base, sanitizeName(intent.name));
  const existing = await stat(ctx.gateway, full);
  if (existing !== null && existing.type === 'file') {
    return {
      action: `Create folder ${full}`,
      confirm: false,
      declineVerb: 'make the folder',
      run: async () => outcome(`"${basename(full)}" already exists as a file.`, `make_dir ${full}: file exists`, true),
    };
  }
  if (existing !== null) {
    return {
      action: `Create folder ${full}`,
      confirm: false,
      declineVerb: 'make the folder',
      run: async () => outcome(`${full} already exists.`, `make_dir ${full}: already exists`),
    };
  }
  return {
    action: `Create folder ${full}`,
    confirm: false,
    declineVerb: 'make the folder',
    run: async () => {
      await ctx.gateway.call('fs.mkdir', { path: full, recursive: true });
      return outcome(`Created folder ${full}.`, `make_dir ${full}`);
    },
  };
}

/** The shared write plan for create/overwrite: confirm when something is replaced. */
async function planWriteFile(
  ctx: ToolContext,
  path: string,
  content: string,
  verb: 'create' | 'overwrite',
): Promise<ToolPlan> {
  const existing = await stat(ctx.gateway, path);
  if (existing !== null && existing.type === 'dir') {
    return {
      action: `Write ${path}`,
      confirm: false,
      declineVerb: `write ${basename(path)}`,
      run: async () => outcome(`"${basename(path)}" is a directory.`, `write ${path}: is a dir`, true),
    };
  }
  const replaces = existing !== null;
  const warning = dirtyWarning(ctx, path);
  return {
    action: replaces ? `Overwrite ${path}` : `Create ${path}`,
    // Plan §4.2: create_file is safe on a new path only; overwriting confirms.
    // An open editor with unsaved changes always confirms (plan §4.3 warning).
    confirm: replaces || warning !== undefined,
    declineVerb: `${verb === 'overwrite' ? 'overwrite' : 'replace'} ${basename(path)}`,
    ...(warning !== undefined ? { warning } : {}),
    run: async () => {
      await ctx.gateway.call('fs.write', { path, data: encoder.encode(content) });
      ctx.state.lastFile = path;
      return outcome(
        replaces ? `Overwrote ${path}.` : `Created ${path}.`,
        `${verb === 'overwrite' ? 'overwrite' : 'create'} ${path}`,
      );
    },
  };
}

async function planCreateFile(intent: Extract<Intent, { tool: 'create_file' }>, ctx: ToolContext): Promise<ToolPlan> {
  const full = joinPath(HOME, fileNameWithDefault(intent.name));
  return planWriteFile(ctx, full, intent.content ?? '', 'create');
}

async function planOverwriteFile(intent: Extract<Intent, { tool: 'overwrite_file' }>, ctx: ToolContext): Promise<ToolPlan> {
  const path = await resolveExisting(intent.target, ctx);
  if (path === null) {
    // Nothing to overwrite: creating the file replaces nothing, so it is safe.
    const full = joinPath(HOME, fileNameWithDefault(intent.target));
    return planWriteFile(ctx, full, intent.content, 'create');
  }
  return planWriteFile(ctx, path, intent.content, 'overwrite');
}

async function planAppendFile(intent: Extract<Intent, { tool: 'append_file' }>, ctx: ToolContext): Promise<ToolPlan> {
  const path = await resolveExisting(intent.target, ctx);
  if (path === null) {
    // fs.append creates a missing file; nothing is replaced, so no confirm.
    const full = joinPath(HOME, fileNameWithDefault(intent.target));
    return {
      action: `Create ${full} and append`,
      confirm: false,
      declineVerb: `append to ${basename(full)}`,
      run: async () => {
        await ctx.gateway.call('fs.append', { path: full, data: encoder.encode(intent.content) });
        ctx.state.lastFile = full;
        return outcome(
          `I couldn't find "${intent.target}", so I created ${full} with the text.`,
          `append ${full} (created)`,
        );
      },
    };
  }
  const warning = dirtyWarning(ctx, path);
  return {
    action: `Append to ${path}`,
    // Appending replaces nothing (plan §4.2), but writing into a file an open
    // editor has unsaved changes to always confirms (plan §4.3 warning).
    confirm: warning !== undefined,
    declineVerb: `append to ${basename(path)}`,
    ...(warning !== undefined ? { warning } : {}),
    run: async () => {
      await ctx.gateway.call('fs.append', { path, data: encoder.encode(intent.content) });
      ctx.state.lastFile = path;
      return outcome(`Added to ${path}.`, `append ${path}`);
    },
  };
}

/** Resolve a move/copy destination: a directory target takes the source's name. */
async function resolveDestination(raw: string, fromPath: string, ctx: ToolContext): Promise<string> {
  const text = raw.trim();
  let target = text.startsWith('/') ? normalizePath(text) : joinPath(HOME, text);
  if ((await stat(ctx.gateway, target))?.type === 'dir') {
    target = joinPath(target, basename(fromPath));
  }
  return target;
}

async function planMove(intent: Extract<Intent, { tool: 'move' }>, ctx: ToolContext): Promise<ToolPlan> {
  const from = await resolveExisting(intent.from, ctx);
  if (from === null) {
    return {
      action: `Move ${intent.from}`,
      confirm: false,
      declineVerb: `move ${intent.from}`,
      run: async () => outcome(`I couldn't find "${intent.from}".`, `move ${intent.from}: not found`, true),
    };
  }
  const to = await resolveDestination(intent.to, from, ctx);
  const replaces = (await stat(ctx.gateway, to)) !== null;
  const warning = dirtyWarning(ctx, from);
  return {
    action: `Move ${from} to ${to}${replaces ? ` (replacing ${basename(to)})` : ''}`,
    // Plan §4.2: a move always moves data, so it always confirms.
    confirm: true,
    declineVerb: `move ${basename(from)}`,
    ...(warning !== undefined ? { warning } : {}),
    run: async () => {
      await ctx.gateway.call('fs.rename', { from, to });
      if (ctx.state.lastFile === from) ctx.state.lastFile = to;
      return outcome(`Moved ${basename(from)} to ${to}.`, `move ${from} -> ${to}`);
    },
  };
}

async function planCopy(intent: Extract<Intent, { tool: 'copy' }>, ctx: ToolContext): Promise<ToolPlan> {
  const from = await resolveExisting(intent.from, ctx);
  if (from === null) {
    return {
      action: `Copy ${intent.from}`,
      confirm: false,
      declineVerb: `copy ${intent.from}`,
      run: async () => outcome(`I couldn't find "${intent.from}".`, `copy ${intent.from}: not found`, true),
    };
  }
  const to = await resolveDestination(intent.to, from, ctx);
  const replaces = (await stat(ctx.gateway, to)) !== null;
  return {
    action: `Copy ${from} to ${to}${replaces ? ` (replacing ${basename(to)})` : ''}`,
    // Plan §4.2: copying onto a new path is safe; onto an existing one it
    // replaces data, so it confirms.
    confirm: replaces,
    declineVerb: `copy ${basename(from)}`,
    run: async () => {
      const reply = await ctx.gateway.call('fs.copy', { from, to });
      const bytes = typeof reply === 'object' && reply !== null && typeof (reply as { bytes?: unknown }).bytes === 'number'
        ? (reply as { bytes: number }).bytes
        : 0;
      return outcome(`Copied ${basename(from)} (${formatBytes(bytes)}).`, `copy ${from} -> ${to}`);
    },
  };
}

async function planTrash(intent: Extract<Intent, { tool: 'trash' }>, ctx: ToolContext): Promise<ToolPlan> {
  const path = await resolveExisting(intent.target, ctx);
  if (path === null) {
    return {
      action: `Delete ${intent.target}`,
      confirm: false,
      declineVerb: `delete ${intent.target}`,
      run: async () => outcome(`I couldn't find "${intent.target}".`, `trash ${intent.target}: not found`, true),
    };
  }
  return {
    action: `Move ${path} to the trash`,
    // Plan §4.2: trash always confirms (it is the only deletion path there is).
    confirm: true,
    declineVerb: `delete ${basename(path)}`,
    run: async () => {
      const reply = await ctx.gateway.call('fs.trash', { path });
      const trashed = typeof reply === 'object' && reply !== null && typeof (reply as { path?: unknown }).path === 'string'
        ? (reply as { path: string }).path
        : '/.trash';
      if (ctx.state.lastFile === path) ctx.state.lastFile = null;
      return outcome(`Moved ${basename(path)} to the trash.`, `trash ${path} -> ${trashed}`);
    },
  };
}

async function planSetTheme(intent: Extract<Intent, { tool: 'set_theme' }>, ctx: ToolContext): Promise<ToolPlan> {
  return {
    action: `Set theme to ${intent.theme}`,
    confirm: false,
    declineVerb: 'change the theme',
    run: async () => {
      await ctx.gateway.call('ui.appearance', { theme: intent.theme });
      return outcome(
        intent.theme === 'system' ? 'Switched to the system theme.' : `Switched to ${intent.theme} mode.`,
        `set_theme ${intent.theme}`,
      );
    },
  };
}

async function planSetWallpaper(intent: Extract<Intent, { tool: 'set_wallpaper' }>, ctx: ToolContext): Promise<ToolPlan> {
  const text = stripDemonstratives(intent.name.trim().toLowerCase());
  const preset = WALLPAPERS.find((w) => w.id === text || w.name.toLowerCase() === text);
  if (preset === undefined) {
    return {
      action: `Set wallpaper to ${intent.name}`,
      confirm: false,
      declineVerb: 'change the wallpaper',
      run: async () =>
        outcome(
          `I don't have a wallpaper called "${intent.name}". I have: ${WALLPAPERS.map((w) => w.id).join(', ')}.`,
          `set_wallpaper ${intent.name}: unknown`,
          true,
        ),
    };
  }
  return {
    action: `Set wallpaper to ${preset.id}`,
    confirm: false,
    declineVerb: 'change the wallpaper',
    run: async () => {
      await ctx.gateway.call('ui.appearance', { wallpaper: preset.id });
      return outcome(`Wallpaper set to ${preset.name}.`, `set_wallpaper ${preset.id}`);
    },
  };
}

async function planProcesses(_intent: Intent, ctx: ToolContext): Promise<ToolPlan> {
  return {
    action: 'List processes',
    confirm: false,
    declineVerb: 'list processes',
    run: async () => {
      const processes = await listProcesses(ctx.gateway);
      if (processes.length === 0) return outcome('No processes are running.', 'processes: none');
      const shown = processes.slice(0, 8).map((p) => `${p.name} (pid ${String(p.pid)})`).join(', ');
      const more = processes.length > 8 ? `, and ${String(processes.length - 8)} more` : '';
      return outcome(`Running: ${shown}${more}.`, `processes: ${String(processes.length)}`);
    },
  };
}

async function planKillProcess(intent: Extract<Intent, { tool: 'kill_process' }>, ctx: ToolContext): Promise<ToolPlan> {
  const match = await resolveProcess(intent.target, ctx.gateway);
  if (match === null) {
    return {
      action: `Kill ${intent.target}`,
      confirm: false,
      declineVerb: `kill ${intent.target}`,
      run: async () => outcome(`I don't see a process called "${intent.target}".`, `kill_process ${intent.target}: not found`, true),
    };
  }
  if (match.pid === ctx.gateway.pid()) {
    return {
      action: `Kill ${match.name} (pid ${String(match.pid)})`,
      confirm: false,
      declineVerb: `kill ${match.name}`,
      run: async () => outcome("I can't close myself.", `kill_process ${match.name}: self refused`, true),
    };
  }
  return {
    action: `Kill ${match.name} (pid ${String(match.pid)})`,
    // Plan §4.2: killing a process always confirms.
    confirm: true,
    declineVerb: `kill ${match.name}`,
    warning: 'Unsaved work in that app will be lost.',
    run: async () => {
      await ctx.gateway.call('proc.kill', { pid: match.pid, signal: 'SIGTERM' });
      return outcome(`Closed ${match.name}.`, `kill ${match.name} (pid ${String(match.pid)})`);
    },
  };
}

async function planCalculate(intent: Extract<Intent, { tool: 'calculate' }>, _ctx: ToolContext): Promise<ToolPlan> {
  return {
    action: `Calculate ${intent.expr}`,
    confirm: false,
    declineVerb: 'calculate',
    run: async () => {
      try {
        const value = evaluate(intent.expr);
        return outcome(`${intent.expr} = ${formatResult(value)}.`, `calculate ${intent.expr} = ${formatResult(value)}`);
      } catch {
        return outcome('I couldn\'t work that out.', `calculate ${intent.expr}: invalid`, true);
      }
    },
  };
}

async function planTetris(intent: Extract<Intent, { tool: 'tetris' }>, ctx: ToolContext): Promise<ToolPlan> {
  const windows = await listWindows(ctx.gateway);
  const running = windows.some((w) => w.appId === 'tetris');
  // start/pause/resume/mute/unmute all travel through the assistant glue to
  // the TetrisGlue's host bridge (main.ts owns the ref); the glue decides
  // conditional mute/unmute and waits for the frame to be ready.
  if (intent.command === 'start') {
    const mode = intent.mode !== undefined && TETRIS_MODES.includes(intent.mode) ? intent.mode : 'marathon';
    return {
      action: `Start Tetris (${mode})`,
      confirm: false,
      declineVerb: 'start tetris',
      run: async () => {
        await ctx.gateway.call('ui.open', { appId: 'tetris' });
        ctx.gateway.post({ kind: 'app', payload: { type: 'agent-tetris', command: 'start', mode } });
        return outcome(`Starting ${mode === 'marathon' ? 'Tetris' : `a ${mode} of Tetris`}.`, `tetris start ${mode}`);
      },
    };
  }
  if (!running) {
    return {
      action: `${intent.command} Tetris`,
      confirm: false,
      declineVerb: intent.command,
      run: async () => outcome('Tetris is not open.', `tetris ${intent.command}: not running`, true),
    };
  }
  const says: Record<string, string> = {
    pause: 'Pausing Tetris.',
    resume: 'Resuming Tetris.',
    mute: 'Muting Tetris.',
    unmute: 'Unmuting Tetris.',
  };
  return {
    action: `${intent.command === 'unmute' ? 'Unmute' : intent.command === 'mute' ? 'Mute' : intent.command === 'pause' ? 'Pause' : 'Resume'} Tetris`,
    confirm: false,
    declineVerb: intent.command,
    run: async () => {
      ctx.gateway.post({ kind: 'app', payload: { type: 'agent-tetris', command: intent.command } });
      return outcome(says[intent.command] ?? 'Done.', `tetris ${intent.command}`);
    },
  };
}

async function planHush(_intent: Intent, ctx: ToolContext): Promise<ToolPlan> {
  return {
    action: 'Stop talking',
    confirm: false,
    declineVerb: 'stop talking',
    run: async () => {
      await ctx.gateway.call('ai.hush', {});
      return outcome("Okay, I'll be quiet.", 'hush');
    },
  };
}

/** Route one parsed intent to its planner. */
async function planIntent(intent: Intent, ctx: ToolContext): Promise<ToolPlan> {
  switch (intent.tool) {
    case 'open_anything':
      return planOpen(intent, ctx);
    case 'list_apps':
      return planListApps(intent, ctx);
    case 'window':
      return planWindow(intent, ctx);
    case 'list_files':
      return planListFiles(intent, ctx);
    case 'read_file':
      return planReadFile(intent, ctx);
    case 'find_file':
      return planFindFile(intent, ctx);
    case 'make_dir':
      return planMakeDir(intent, ctx);
    case 'create_file':
      return planCreateFile(intent, ctx);
    case 'overwrite_file':
      return planOverwriteFile(intent, ctx);
    case 'append_file':
      return planAppendFile(intent, ctx);
    case 'move':
      return planMove(intent, ctx);
    case 'copy':
      return planCopy(intent, ctx);
    case 'trash':
      return planTrash(intent, ctx);
    case 'set_theme':
      return planSetTheme(intent, ctx);
    case 'set_wallpaper':
      return planSetWallpaper(intent, ctx);
    case 'processes':
      return planProcesses(intent, ctx);
    case 'kill_process':
      return planKillProcess(intent, ctx);
    case 'calculate':
      return planCalculate(intent, ctx);
    case 'tetris':
      return planTetris(intent, ctx);
    case 'hush':
      return planHush(intent, ctx);
  }
}

/**
 * Run one tool: plan it, confirm when the risk rules say so (destructive per
 * §4.2, or anything non-read after a read_file in this turn per §4.3), then
 * execute. Never executes output that was not approved.
 */
export async function runTool(intent: Intent, ctx: ToolContext): Promise<ToolOutcome> {
  let plan: ToolPlan;
  try {
    plan = await planIntent(intent, ctx);
  } catch (error) {
    const say = describeError(error);
    return outcome(say, `error: ${say}`, true);
  }
  const escalate = ctx.state.sawRead && !READ_ONLY_TOOLS.has(intent.tool);
  if (plan.confirm || escalate) {
    const approved = await ctx.confirm({
      action: plan.action,
      ...(plan.warning !== undefined ? { warning: plan.warning } : {}),
    });
    if (!approved) {
      return outcome(`OK, I didn't ${plan.declineVerb}.`, `declined: ${plan.action}`, true);
    }
  }
  try {
    return await plan.run();
  } catch (error) {
    const say = describeError(error);
    return outcome(say, `error: ${plan.action} — ${say}`, true);
  }
}
