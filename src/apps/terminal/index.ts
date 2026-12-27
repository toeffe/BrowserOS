// Terminal — the shell host. The shell engine (src/shell) runs inside this
// worker; the main-thread glue renders output and forwards keystrokes. The
// kernel routes both directions: glue -> push topic 'ui' -> onHost, worker
// `app` messages -> desktop glue.
//
// The worker owns the input line and the command history; the glue is a dumb
// renderer. History persists to /home/user/.history (created on first append);
// a first boot without the file simply starts with an empty history.

import { createClient } from '../../kernel/client';
import { SyscallError } from '../../kernel/errors';
import { Shell } from '../../shell/executor';
import type { ExecEnv, ExecIo } from '../../shell/executor';
import type { Keystroke, RenderCommand } from './protocol';

const client = createClient();

const HISTORY_PATH = '/home/user/.history';
const BANNER = 'NovaOS shell — type `help` for the built-ins.\n';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let shell: Shell | undefined;
let line = '';
let busy = false;
let ready = false;

/** Emit a render command to the UI glue. */
function emit(command: RenderCommand): void {
  client.post({ kind: 'app', payload: command });
}

/** The prompt, derived from the shell's working directory. */
function promptText(): string {
  const cwd = shell?.currentDir ?? '/home/user';
  return `user@novaos:${cwd}$ `;
}

function renderPrompt(): void {
  emit({ kind: 'prompt', text: promptText() });
}

/**
 * The shell's view of output. stdout goes verbatim (it may carry the '\x0c'
 * clear protocol); stderr is normalised to end with a newline, because the
 * engine's error renderer emits messages without one.
 */
const io: ExecIo = {
  out: (text) => emit({ kind: 'print', text }),
  err: (text) => emit({ kind: 'print', text: text.endsWith('\n') ? text : `${text}\n` }),
};

const env: ExecEnv = {
  call: (method, params) => client.call(method, params),
  home: '/home/user',
  remember: (commandLine) => {
    // Persist for the next boot; a failed append must never break the shell.
    void client
      .call('fs.append', { path: HISTORY_PATH, data: encoder.encode(`${commandLine}\n`) })
      .catch((error: unknown) => {
        console.warn('history append failed', error);
      });
  },
  exit: () => {
    // Cooperative exit: the kernel reaps the process once the reply lands.
    void client.call('sys.exit', { code: 0 }).catch(() => {
      // The worker is terminated right after; a dropped reply is expected.
    });
  },
};

/** Run one line and re-prompt when it finishes. */
async function runLine(commandLine: string): Promise<void> {
  if (shell === undefined) return;
  busy = true;
  try {
    await shell.runLine(commandLine);
  } finally {
    busy = false;
    renderPrompt();
  }
}

/** Tab completion over the built-in command names. */
async function complete(): Promise<void> {
  if (shell === undefined) return;
  const parts = line.split(/\s+/);
  const last = parts[parts.length - 1] ?? '';
  const matches = shell.commands.filter((name) => name.startsWith(last));
  if (matches.length === 0) return;
  let prefix = matches[0] ?? '';
  for (const name of matches.slice(1)) {
    let index = 0;
    while (index < prefix.length && index < name.length && prefix[index] === name[index]) index += 1;
    prefix = prefix.slice(0, index);
  }
  const tail = prefix.slice(last.length);
  if (tail !== '') {
    // Unique (or partial) completion: insert it and stay on the line.
    line += tail;
    emit({ kind: 'print', text: tail });
    return;
  }
  // Ambiguous: show every candidate, then re-prompt.
  emit({ kind: 'print', text: '\n' });
  emit({ kind: 'print', text: `${matches.join('  ')}\n` });
  renderPrompt();
}

/** Handle one keystroke event from the UI glue. */
function onKeystroke(payload: unknown): void {
  if (!ready || shell === undefined) return;
  if (typeof payload !== 'object' || payload === null) return;
  const event = payload as Partial<Keystroke>;
  switch (event.kind) {
    case 'key': {
      if (typeof event.key !== 'string' || event.key.length === 0) return;
      if (busy) return; // input during a running command is ignored
      line += event.key;
      emit({ kind: 'print', text: event.key });
      return;
    }
    case 'backspace': {
      if (line === '') return;
      line = line.slice(0, -1);
      emit({ kind: 'erase' });
      return;
    }
    case 'enter': {
      if (busy) return;
      emit({ kind: 'print', text: '\n' });
      const commandLine = line;
      line = '';
      void runLine(commandLine);
      return;
    }
    case 'tab': {
      if (busy) return;
      void complete();
      return;
    }
    case 'ctrl-c': {
      if (busy) return;
      line = '';
      emit({ kind: 'print', text: '^C\n' });
      renderPrompt();
      return;
    }
    default:
      return;
  }
}

/** Load the persisted history; a missing file is simply an empty history. */
async function seedHistory(): Promise<void> {
  try {
    const reply = await client.call('fs.read', { path: HISTORY_PATH });
    if (typeof reply !== 'object' || reply === null) return;
    const data = (reply as { data?: unknown }).data;
    if (!(data instanceof Uint8Array)) return;
    shell?.seedHistory(decoder.decode(data).split('\n'));
  } catch (error) {
    if (error instanceof SyscallError && error.code === 'ENOENT') return; // first boot
    console.warn('history seed failed', error);
  }
}

async function boot(): Promise<void> {
  shell = new Shell(env, io);
  await seedHistory();
  emit({ kind: 'print', text: BANNER });
  renderPrompt();
  ready = true;
}

client.configure({
  // markReady must happen once the port is attached — inside onInit, not at
  // module top level (the port arrives asynchronously).
  onInit(_pid: number): void {
    client.markReady();
    void boot();
  },
  onKernelCall(method: string): unknown {
    if (method === 'sys.ping') return { ok: true }; // stay off the hung list
    throw new Error(`terminal does not handle kernel call "${method}"`);
  },
  onSignal(signal: 'SIGTERM' | 'SIGKILL'): void {
    if (signal === 'SIGTERM') env.exit(); // leave on our own terms
    // SIGKILL: the kernel terminates the worker; nothing to clean up.
  },
  onHost: (payload: unknown) => onKeystroke(payload),
});
