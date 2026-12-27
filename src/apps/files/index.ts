// Files — browse the virtual file system, Explorer style. The worker owns
// the current directory, the navigation history stack and every fs call;
// the glue renders the listing and chrome and forwards clicks. It also
// watches the current directory (fs.watch) and re-renders live when the
// kernel reports changes, the way Explorer refreshes as you touch files.
// Directories navigate on click, files hand their path to the Text Editor
// through the glue's launch channel (no new syscalls involved).

import { createClient } from '../../kernel/client';
import { SyscallError } from '../../kernel/errors';
import type { DirEntry } from '../../kernel/syscalls';
import { dirname, joinPath, normalizePath } from '../../fs/paths';
import { sortEntries } from './listing';
import type { SortDir, SortKey } from './protocol';
import type { FilesInput, FilesRender } from './protocol';

const client = createClient();

/** Longest navigation history we keep; older entries fall off the front. */
const HISTORY_LIMIT = 100;

let cwd = '/home/user';
/** Navigation history; `historyIndex` points at the directory on screen. */
let history: string[] = [cwd];
let historyIndex = 0;
let entries: DirEntry[] = [];
let sortKey: SortKey = 'name';
let sortDir: SortDir = 'asc';
/** The fs.watch handle for the current directory (null when unwatched). */
let watchId: number | null = null;

function emit(payload: FilesRender | { kind: 'open'; path: string }): void {
  client.post({ kind: 'app', payload });
}

function errorText(error: unknown): string {
  if (error instanceof SyscallError) return `${error.code}: ${error.message}`;
  return String(error);
}

/** Navigation history state for the back/forward buttons. */
function navState(): { canBack: boolean; canForward: boolean } {
  return {
    canBack: historyIndex > 0,
    canForward: historyIndex < history.length - 1,
  };
}

/** Read the current directory, sort it and render. Does not touch watches. */
async function render(): Promise<void> {
  try {
    const reply = await client.call('fs.readdir', { path: cwd });
    if (typeof reply !== 'object' || reply === null) throw new Error('bad fs.readdir reply');
    const listing = (reply as { entries?: DirEntry[] }).entries ?? [];
    entries = sortEntries(listing, sortKey, sortDir);
    emit({ kind: 'render', path: cwd, entries, sortKey, sortDir, ...navState() });
  } catch (error) {
    entries = [];
    emit({ kind: 'render', path: cwd, entries: [], sortKey, sortDir, ...navState(), error: errorText(error) });
  }
}

/**
 * Point the live watch at a directory (or drop it). Watches are
 * best-effort: a failed watch just means no live refresh, nothing breaks.
 */
async function setWatch(path: string | null): Promise<void> {
  if (watchId !== null) {
    try {
      await client.call('fs.unwatch', { watchId });
    } catch {
      // The watch may already be gone (e.g. service reset); nothing to do.
    }
    watchId = null;
  }
  if (path === null) return;
  try {
    const reply = await client.call('fs.watch', { path });
    if (typeof reply !== 'object' || reply === null) return;
    const id = (reply as { watchId?: unknown }).watchId;
    if (typeof id === 'number') watchId = id;
  } catch {
    // No watch, no live refresh — the listing itself still works.
  }
}

/**
 * Move to a directory and record it in the history (dropping any forward
 * history, like a browser). `record === false` only re-points the watch and
 * re-renders — used when the user edits files and we just re-list.
 */
async function navigate(path: string, record: boolean): Promise<void> {
  let normalized: string;
  try {
    normalized = normalizePath(path);
  } catch {
    return; // not an absolute path — ignore rather than crash the worker
  }
  cwd = normalized;
  if (record) {
    history = history.slice(0, historyIndex + 1);
    history.push(cwd);
    if (history.length > HISTORY_LIMIT) {
      history = history.slice(history.length - HISTORY_LIMIT);
      historyIndex = HISTORY_LIMIT - 1;
    } else {
      historyIndex = history.length - 1;
    }
  }
  await setWatch(cwd);
  await render();
}

/** Activate a row: directories navigate, files open in the editor. */
async function activate(name: string): Promise<void> {
  const entry = entries.find((candidate) => candidate.name === name);
  if (entry === undefined) return;
  const target = joinPath(cwd, name);
  if (entry.type === 'dir') {
    await navigate(target, true);
    return;
  }
  emit({ kind: 'open', path: target });
}

/** Create the next free `untitled*.txt` in the current directory. */
async function createFile(): Promise<void> {
  const taken = new Set(entries.map((entry) => entry.name));
  let name = 'untitled.txt';
  let index = 1;
  while (taken.has(name)) {
    name = `untitled-${String(index)}.txt`;
    index += 1;
  }
  try {
    await client.call('fs.write', { path: joinPath(cwd, name), data: new Uint8Array(0) });
    await render();
  } catch (error) {
    emit({ kind: 'render', path: cwd, entries, sortKey, sortDir, ...navState(), error: errorText(error) });
  }
}

/** Column sort: a new key starts ascending; the active key flips direction. */
function toggleSort(key: SortKey): void {
  if (key === sortKey) {
    sortDir = sortDir === 'asc' ? 'desc' : 'asc';
  } else {
    sortKey = key;
    sortDir = 'asc';
  }
  void render();
}

function onInput(payload: unknown): void {
  if (typeof payload !== 'object' || payload === null) return;
  const input = payload as Partial<FilesInput>;
  switch (input.kind) {
    case 'activate':
      if (typeof input.name === 'string' && input.name !== '') void activate(input.name);
      return;
    case 'goto':
      if (typeof input.path === 'string' && input.path !== '') void navigate(input.path, true);
      return;
    case 'back':
      if (historyIndex > 0) {
        historyIndex -= 1;
        cwd = history[historyIndex] ?? cwd;
        void setWatch(cwd).then(render);
      }
      return;
    case 'forward':
      if (historyIndex < history.length - 1) {
        historyIndex += 1;
        cwd = history[historyIndex] ?? cwd;
        void setWatch(cwd).then(render);
      }
      return;
    case 'up':
      if (cwd !== '/') void navigate(dirname(cwd), true);
      return;
    case 'sort':
      if (input.key === 'name' || input.key === 'mtime' || input.key === 'type' || input.key === 'size') {
        toggleSort(input.key);
      }
      return;
    case 'new-file':
      void createFile();
      return;
    case 'refresh':
      void setWatch(cwd).then(render);
      return;
    default:
      return;
  }
}

/**
 * Kernel pushes: an `fs` change anywhere under the watched tree re-lists the
 * current directory, so the window refreshes live like Explorer.
 */
function onPush(topic: string): void {
  if (topic === 'fs') void render();
}

client.configure({
  onInit(): void {
    client.markReady();
    void setWatch(cwd).then(render);
  },
  onPush,
  onKernelCall(method: string): unknown {
    if (method === 'sys.ping') return { ok: true }; // stay off the hung list
    throw new Error(`files does not handle kernel call "${method}"`);
  },
  onSignal(signal: 'SIGTERM' | 'SIGKILL'): void {
    if (signal === 'SIGTERM') {
      // Give up our watch before exiting; the kernel drops pushes to exited
      // pids anyway, but a tidy exit keeps the watch table clean.
      if (watchId !== null) {
        void client.call('fs.unwatch', { watchId }).catch(() => undefined);
      }
      void client.call('sys.exit', { code: 0 }).catch(() => {
        // The worker is terminated right after; a dropped reply is expected.
      });
    }
  },
  onHost: (payload: unknown) => onInput(payload),
});
