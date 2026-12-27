// Files — browse the virtual file system. The worker owns the current
// directory and every fs call; the glue renders the listing and forwards
// clicks. Directories navigate on click, files hand their path to the Text
// Editor through the glue's launch channel (no new syscalls involved).

import { createClient } from '../../kernel/client';
import { SyscallError } from '../../kernel/errors';
import type { DirEntry } from '../../kernel/syscalls';
import { dirname, joinPath } from '../../fs/paths';
import type { FilesInput, FilesRender } from './protocol';

const client = createClient();

let cwd = '/home/user';
let entries: DirEntry[] = [];

function emit(payload: FilesRender | { kind: 'open'; path: string }): void {
  client.post({ kind: 'app', payload });
}

function errorText(error: unknown): string {
  if (error instanceof SyscallError) return `${error.code}: ${error.message}`;
  return String(error);
}

/** Read the current directory and render it. */
async function render(): Promise<void> {
  try {
    const reply = await client.call('fs.readdir', { path: cwd });
    if (typeof reply !== 'object' || reply === null) throw new Error('bad fs.readdir reply');
    const listing = (reply as { entries?: DirEntry[] }).entries ?? [];
    entries = listing;
    emit({ kind: 'render', path: cwd, entries });
  } catch (error) {
    entries = [];
    emit({ kind: 'render', path: cwd, entries: [], error: errorText(error) });
  }
}

/** Activate a row: directories navigate, files open in the editor. */
async function activate(name: string): Promise<void> {
  const entry = entries.find((candidate) => candidate.name === name);
  if (entry === undefined) return;
  const target = joinPath(cwd, name);
  if (entry.type === 'dir') {
    cwd = target;
    await render();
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
    emit({ kind: 'render', path: cwd, entries, error: errorText(error) });
  }
}

function onInput(payload: unknown): void {
  if (typeof payload !== 'object' || payload === null) return;
  const input = payload as Partial<FilesInput>;
  switch (input.kind) {
    case 'activate':
      if (typeof input.name === 'string' && input.name !== '') void activate(input.name);
      return;
    case 'up':
      if (cwd !== '/') {
        cwd = dirname(cwd);
        void render();
      }
      return;
    case 'new-file':
      void createFile();
      return;
    case 'refresh':
      void render();
      return;
    default:
      return;
  }
}

client.configure({
  onInit(): void {
    client.markReady();
    void render();
  },
  onKernelCall(method: string): unknown {
    if (method === 'sys.ping') return { ok: true }; // stay off the hung list
    throw new Error(`files does not handle kernel call "${method}"`);
  },
  onSignal(signal: 'SIGTERM' | 'SIGKILL'): void {
    if (signal === 'SIGTERM') {
      void client.call('sys.exit', { code: 0 }).catch(() => {
        // The worker is terminated right after; a dropped reply is expected.
      });
    }
  },
  onHost: (payload: unknown) => onInput(payload),
});
