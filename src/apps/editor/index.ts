// Text Editor — open a file's text, edit it in the glue's textarea, save
// back through fs.write. Launched from the launcher on a default scratch
// file, or from Files with a concrete path via the kernel-side launch args.

import { createClient } from '../../kernel/client';
import { SyscallError } from '../../kernel/errors';
import type { EditorLoad, EditorStatus } from './protocol';

const client = createClient();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const DEFAULT_PATH = '/home/user/untitled.txt';

let path = DEFAULT_PATH;

function emit(payload: EditorLoad | EditorStatus): void {
  client.post({ kind: 'app', payload });
}

function errorText(error: unknown): string {
  if (error instanceof SyscallError) return `${error.code}: ${error.message}`;
  return String(error);
}

/** Read the launch target; a missing file simply starts empty. */
async function loadFile(): Promise<void> {
  try {
    const reply = await client.call('fs.read', { path });
    if (typeof reply !== 'object' || reply === null) throw new Error('bad fs.read reply');
    const data = (reply as { data?: unknown }).data;
    if (!(data instanceof Uint8Array)) throw new Error('bad fs.read reply');
    emit({ kind: 'load', path, text: decoder.decode(data), missing: false });
  } catch (error) {
    if (error instanceof SyscallError && error.code === 'ENOENT') {
      emit({ kind: 'load', path, text: '', missing: true });
      return;
    }
    emit({ kind: 'status', message: errorText(error), level: 'error' });
  }
}

/** Persist the textarea's contents. */
async function save(text: string): Promise<void> {
  try {
    await client.call('fs.write', { path, data: encoder.encode(text) });
    emit({ kind: 'status', message: `Saved ${path}`, level: 'ok' });
  } catch (error) {
    emit({ kind: 'status', message: errorText(error), level: 'error' });
  }
}

function onInput(payload: unknown): void {
  if (typeof payload !== 'object' || payload === null) return;
  const input = payload as { kind?: unknown; text?: unknown };
  if (input.kind === 'save' && typeof input.text === 'string') void save(input.text);
}

client.configure({
  onInit(_pid: number, args?: Record<string, unknown>): void {
    client.markReady();
    if (typeof args?.path === 'string' && args.path !== '') path = args.path;
    void loadFile();
  },
  onKernelCall(method: string): unknown {
    if (method === 'sys.ping') return { ok: true }; // stay off the hung list
    throw new Error(`editor does not handle kernel call "${method}"`);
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
