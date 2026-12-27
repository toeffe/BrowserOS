// Settings — the storage half. Appearance changes never reach this worker
// (the glue applies them directly through the AppearanceManager it was built
// with); what lives here is storage.usage and the factory reset, which asks
// the user to confirm first through the ui service.

import { createClient } from '../../kernel/client';
import { SyscallError } from '../../kernel/errors';
import type { SettingsToGlue } from './protocol';

const client = createClient();

function emit(payload: SettingsToGlue): void {
  client.post({ kind: 'app', payload });
}

function errorText(error: unknown): string {
  if (error instanceof SyscallError) return `${error.code}: ${error.message}`;
  return String(error);
}

/** Report current storage usage to the glue. */
async function reportUsage(): Promise<void> {
  try {
    const reply = await client.call('storage.usage', {});
    if (typeof reply !== 'object' || reply === null) throw new Error('bad storage.usage reply');
    const record = reply as { usage?: unknown; quota?: unknown; reported?: unknown };
    emit({
      kind: 'usage',
      usage: typeof record.usage === 'number' ? record.usage : 0,
      quota: typeof record.quota === 'number' ? record.quota : 0,
      reported: record.reported === true,
    });
  } catch (error) {
    emit({ kind: 'status', message: errorText(error), level: 'error' });
  }
}

/**
 * Factory reset: confirm with the user, then wipe the stores. The glue
 * reloads the appearance afterwards (the kv store — and with it the
 * appearance record — is gone) and refreshes the usage numbers.
 */
async function resetEverything(): Promise<void> {
  try {
    const reply = await client.call('ui.confirm', {
      title: 'Reset NovaOS',
      message: 'This deletes every file, setting and window layout. NovaOS will recreate the standard layout on next access.',
      confirmLabel: 'Reset everything',
      cancelLabel: 'Keep my data',
    });
    if (typeof reply !== 'object' || reply === null || (reply as { confirmed?: unknown }).confirmed !== true) {
      emit({ kind: 'status', message: 'Reset cancelled.', level: 'info' });
      return;
    }
    await client.call('storage.reset', {});
    emit({ kind: 'reset-done' });
    await reportUsage();
  } catch (error) {
    emit({ kind: 'status', message: errorText(error), level: 'error' });
  }
}

function onInput(payload: unknown): void {
  if (typeof payload !== 'object' || payload === null) return;
  const input = payload as { kind?: unknown };
  if (input.kind === 'usage') {
    void reportUsage();
    return;
  }
  if (input.kind === 'reset') void resetEverything();
}

client.configure({
  onInit(): void {
    client.markReady();
    void reportUsage();
  },
  onKernelCall(method: string): unknown {
    if (method === 'sys.ping') return { ok: true }; // stay off the hung list
    throw new Error(`settings does not handle kernel call "${method}"`);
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
