// Task Manager — the process table, live. The worker snapshots it with
// `proc.ps` and relays termination requests through `proc.kill`: SIGTERM for
// the cooperative "End" (the kernel escalates to SIGKILL after a grace
// period), SIGKILL for "Force End". The glue is a dumb renderer; there is no
// state to keep here beyond the last snapshot.

import { createClient } from '../../kernel/client';
import { SyscallError } from '../../kernel/errors';
import type { ProcessInfo } from '../../kernel/syscalls';
import type { TaskInput, TaskRender } from './protocol';

const client = createClient();

function emit(payload: TaskRender): void {
  client.post({ kind: 'app', payload });
}

function errorText(error: unknown): string {
  if (error instanceof SyscallError) return `${error.code}: ${error.message}`;
  return String(error);
}

/** Snapshot the process table and send it to the glue. */
async function render(): Promise<void> {
  try {
    const reply = await client.call('proc.ps', {});
    if (typeof reply !== 'object' || reply === null) throw new Error('bad proc.ps reply');
    const processes = (reply as { processes?: ProcessInfo[] }).processes ?? [];
    emit({ kind: 'render', processes });
  } catch (error) {
    emit({ kind: 'render', processes: [], error: errorText(error) });
  }
}

/** Relay a termination request, then refresh so the row updates. */
async function kill(pid: number, signal: 'SIGTERM' | 'SIGKILL'): Promise<void> {
  try {
    await client.call('proc.kill', { pid, signal });
  } catch (error) {
    emit({ kind: 'render', processes: [], error: errorText(error) });
    return;
  }
  await render();
}

function onInput(payload: unknown): void {
  if (typeof payload !== 'object' || payload === null) return;
  const input = payload as Partial<TaskInput>;
  switch (input.kind) {
    case 'refresh':
      void render();
      return;
    case 'kill':
      if (typeof input.pid === 'number' && (input.signal === 'SIGTERM' || input.signal === 'SIGKILL')) {
        void kill(input.pid, input.signal);
      }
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
    throw new Error(`taskmanager does not handle kernel call "${method}"`);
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