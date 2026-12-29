// Unit tests for the worker-side syscall client (src/kernel/client.ts).
// The client binds to `globalThis.onmessage` via workerScope(); the tests
// fake the bootstrap port transfer and every inbound message kind, and assert
// on what the client posts back over the port.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from './client';
import type { ClientHandlers } from './client';
import { SyscallError } from './errors';
import type { WorkerMessage } from './wire';

interface FakePort {
  postMessage: (message: WorkerMessage, transfer?: ArrayBufferLike[]) => void;
  start: () => void;
  onmessage: ((event: MessageEvent) => void) | null;
}

function makePort(): FakePort {
  const port: FakePort = {
    postMessage: vi.fn() as FakePort['postMessage'],
    start: vi.fn(),
    onmessage: null,
  };
  return port;
}

/** Run createClient() and capture the bootstrap handler it installs. */
function boot(): { port: FakePort; client: ReturnType<typeof createClient> } {
  const port = makePort();
  const client = createClient();
  // globalThis.onmessage is typed as a Window listener; the client installs a
  // plain handler, so narrow the type before calling it.
  const bootstrap: ((event: MessageEvent) => void) | null = globalThis.onmessage;
  if (bootstrap === null) throw new Error('createClient did not install scope.onmessage');
  bootstrap({ ports: [port] } as unknown as MessageEvent);
  return { port, client };
}

/** Deliver one message to the client (as the kernel would). */
function deliver(port: FakePort, message: WorkerMessage): void {
  if (port.onmessage === null) throw new Error('client never started its port');
  port.onmessage({ data: message } as MessageEvent);
}

/** Let queued microtasks/timers (answerKernelCall) settle. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

let savedOnmessage: ((event: MessageEvent) => void) | null;

beforeEach(() => {
  savedOnmessage = globalThis.onmessage;
});

afterEach(() => {
  globalThis.onmessage = savedOnmessage;
});

describe('createClient — bootstrap', () => {
  it('attaches the transferred port and starts it', () => {
    const { port, client } = boot();
    expect(port.start).toHaveBeenCalled();
    expect(port.postMessage).not.toHaveBeenCalled();
    expect(client.pid()).toBe(0);
  });

  it('ignores a bootstrap message without a transferred port', async () => {
    const client = createClient();
    const bootstrap: ((event: MessageEvent) => void) | null = globalThis.onmessage;
    if (bootstrap === null) throw new Error('no handler installed');
    bootstrap({ ports: [] } as unknown as MessageEvent);
    // Without a port the client stays detached: calls reject with EIO.
    await expect(client.call('proc.ps', {})).rejects.toMatchObject({ code: 'EIO' });
    globalThis.onmessage = null;
  });
});

describe('createClient — call/reply', () => {
  it('rejects calls made before the port arrives', async () => {
    const client = createClient();
    await expect(client.call('proc.ps', {})).rejects.toMatchObject({
      code: 'EIO',
      message: expect.stringContaining('not attached'),
    });
    globalThis.onmessage = null;
  });

  it('posts the syscall and resolves on an ok reply', async () => {
    const { port, client } = boot();
    const promise = client.call('proc.ps', {});
    expect(port.postMessage).toHaveBeenCalledWith({ kind: 'syscall', id: 1, method: 'proc.ps', params: {} });
    deliver(port, { kind: 'sysreply', id: 1, ok: true, value: { processes: [] } });
    await expect(promise).resolves.toEqual({ processes: [] });
  });

  it('rejects on an error reply with the wire code', async () => {
    const { port, client } = boot();
    const promise = client.call('fs.read', { path: '/nope' });
    deliver(port, { kind: 'sysreply', id: 1, ok: false, error: { code: 'ENOENT', message: 'no such file' } });
    const error = await promise.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SyscallError);
    expect((error as SyscallError).code).toBe('ENOENT');
    expect((error as SyscallError).message).toBe('no such file');
  });

  it('ignores a stale reply for a call that was already dropped', async () => {
    const { port, client } = boot();
    const handlers: ClientHandlers = { onPush: vi.fn() };
    client.configure(handlers);
    const promise = client.call('proc.ps', {});
    deliver(port, { kind: 'sysreply', id: 99, ok: true, value: 'stale' }); // unknown id
    deliver(port, { kind: 'sysreply', id: 1, ok: true, value: 'fresh' });
    await expect(promise).resolves.toBe('fresh');
    expect(handlers.onPush).not.toHaveBeenCalled();
  });

  it('numbers successive calls independently', async () => {
    const { port, client } = boot();
    const first = client.call('proc.ps', {});
    const second = client.call('proc.ps', {});
    deliver(port, { kind: 'sysreply', id: 2, ok: true, value: 'second' });
    deliver(port, { kind: 'sysreply', id: 1, ok: true, value: 'first' });
    await expect(first).resolves.toBe('first');
    await expect(second).resolves.toBe('second');
  });
});

describe('createClient — kernel -> worker messages', () => {
  it('delivers init with the pid and launch args', () => {
    const onInit = vi.fn();
    const { port, client } = boot();
    client.configure({ onInit });
    expect(client.pid()).toBe(0);
    deliver(port, { kind: 'init', pid: 7, args: { file: '/home/user/a.txt' } });
    expect(onInit).toHaveBeenCalledWith(7, { file: '/home/user/a.txt' });
    expect(client.pid()).toBe(7);
  });

  it('delivers init without args when the app was launched plain', () => {
    const onInit = vi.fn();
    const { port, client } = boot();
    client.configure({ onInit });
    deliver(port, { kind: 'init', pid: 3 });
    expect(onInit).toHaveBeenCalledWith(3, undefined);
  });

  it('delivers signals', () => {
    const onSignal = vi.fn();
    const { port, client } = boot();
    client.configure({ onSignal });
    deliver(port, { kind: 'signal', signal: 'SIGTERM' });
    deliver(port, { kind: 'signal', signal: 'SIGKILL' });
    expect(onSignal.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
  });

  it('routes ui pushes to onHost and everything else to onPush', () => {
    const onHost = vi.fn();
    const onPush = vi.fn();
    const { port, client } = boot();
    client.configure({ onHost, onPush });
    deliver(port, { kind: 'push', topic: 'ui', payload: { kind: 'focus' } });
    deliver(port, { kind: 'push', topic: 'fs', payload: { path: '/x' } });
    deliver(port, { kind: 'push', topic: 'ai', payload: { state: 'idle' } });
    expect(onHost).toHaveBeenCalledTimes(1);
    expect(onHost).toHaveBeenCalledWith({ kind: 'focus' });
    expect(onPush.mock.calls).toEqual([
      ['fs', { path: '/x' }],
      ['ai', { state: 'idle' }],
    ]);
  });

  it('answers a kernel call through onKernelCall', async () => {
    const onKernelCall = vi.fn(async (method: string) => `pong:${method}`);
    const { port, client } = boot();
    client.configure({ onKernelCall });
    deliver(port, { kind: 'syscall', id: 11, method: 'ping', params: {} });
    await flush();
    expect(onKernelCall).toHaveBeenCalledWith('ping', {});
    expect(port.postMessage).toHaveBeenCalledWith({ kind: 'sysreply', id: 11, ok: true, value: 'pong:ping' });
  });

  it('answers EBUSY when no onKernelCall handler is installed', async () => {
    const { port } = boot();
    deliver(port, { kind: 'syscall', id: 12, method: 'ping', params: {} });
    await flush();
    expect(port.postMessage).toHaveBeenCalledWith({
      kind: 'sysreply',
      id: 12,
      ok: false,
      error: { code: 'EBUSY', message: 'app does not handle kernel call "ping"' },
    });
  });

  it('maps a thrown SyscallError to its code and a plain Error to EIO', async () => {
    let first = true;
    const onKernelCall = vi.fn(async (): Promise<unknown> => {
      if (first) {
        first = false;
        throw new SyscallError('ENOSPC', 'quota');
      }
      throw new Error('kaboom');
    });
    const { port, client } = boot();
    client.configure({ onKernelCall });
    deliver(port, { kind: 'syscall', id: 21, method: 'a', params: {} });
    await flush();
    deliver(port, { kind: 'syscall', id: 22, method: 'b', params: {} });
    await flush();
    expect(port.postMessage).toHaveBeenCalledWith({
      kind: 'sysreply',
      id: 21,
      ok: false,
      error: { code: 'ENOSPC', message: 'quota' },
    });
    expect(port.postMessage).toHaveBeenCalledWith({
      kind: 'sysreply',
      id: 22,
      ok: false,
      error: { code: 'EIO', message: 'kaboom' },
    });
  });
});

describe('createClient — fire-and-forget', () => {
  it('post() forwards arbitrary worker messages', () => {
    const { port, client } = boot();
    client.post({ kind: 'app', payload: { hello: 1 } });
    expect(port.postMessage).toHaveBeenCalledWith({ kind: 'app', payload: { hello: 1 } });
  });

  it('post() and markReady() are safe before the port arrives', () => {
    const client = createClient();
    expect(() => client.post({ kind: 'ready' })).not.toThrow();
    expect(() => client.markReady()).not.toThrow();
    globalThis.onmessage = null;
  });

  it('markReady() posts ready once attached', () => {
    const { port, client } = boot();
    client.markReady();
    expect(port.postMessage).toHaveBeenCalledWith({ kind: 'ready' });
  });

  it('swallows worker-originated kinds the kernel would never send', () => {
    const handlers: ClientHandlers = {};
    const { port, client } = boot();
    client.configure(handlers);
    expect(() => deliver(port, { kind: 'app', payload: 1 })).not.toThrow();
    expect(() => deliver(port, { kind: 'ready' })).not.toThrow();
    expect(port.postMessage).not.toHaveBeenCalled();
  });
});
