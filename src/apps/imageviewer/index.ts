// Image Viewer — renders SVG files from the virtual file system. The worker
// reads the requested path, verifies the contents look like an SVG document
// and posts a percent-encoded data URL back to the glue (rendered via <img>,
// where scripts never run). Binary images are out of scope: the VFS stores
// text, and the viewer says so plainly instead of pretending.

import { createClient } from '../../kernel/client';
import { SyscallError } from '../../kernel/errors';
import type { ViewerInput, ViewerRender } from './protocol';

const client = createClient();

const decoder = new TextDecoder();

function emit(payload: ViewerRender): void {
  client.post({ kind: 'app', payload });
}

function errorText(error: unknown): string {
  if (error instanceof SyscallError) return `${error.code}: ${error.message}`;
  return String(error);
}

/** Read a path and hand it to the glue as a displayable SVG data URL. */
async function open(path: string): Promise<void> {
  try {
    const reply = await client.call('fs.read', { path });
    if (typeof reply !== 'object' || reply === null) throw new Error('bad fs.read reply');
    const data = (reply as { data?: Uint8Array }).data;
    if (data === undefined) throw new Error('bad fs.read reply');
    const text = decoder.decode(data);
    const trimmed = text.trimStart().toLowerCase();
    if (!trimmed.startsWith('<svg') && !trimmed.startsWith('<?xml')) {
      emit({ kind: 'error', message: `${path} is not an SVG document — the viewer renders SVG text files.` });
      return;
    }
    emit({ kind: 'show', path, dataUrl: `data:image/svg+xml,${encodeURIComponent(text)}` });
  } catch (error) {
    emit({ kind: 'error', message: errorText(error) });
  }
}

function onInput(payload: unknown): void {
  if (typeof payload !== 'object' || payload === null) return;
  const input = payload as Partial<ViewerInput>;
  if (input.kind === 'open' && typeof input.path === 'string' && input.path !== '') {
    void open(input.path);
  }
}

client.configure({
  onInit(): void {
    client.markReady();
  },
  onKernelCall(method: string): unknown {
    if (method === 'sys.ping') return { ok: true }; // stay off the hung list
    throw new Error(`imageviewer does not handle kernel call "${method}"`);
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