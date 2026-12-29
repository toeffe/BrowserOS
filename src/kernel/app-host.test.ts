// Unit tests for the app worker host (src/kernel/app-host.ts): launch wires
// a MessageChannel through the worker and reports crashes; everything else
// (worker bundling) is the registry's job and is mocked here.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppManifest } from './syscalls';

const createAppWorker = vi.hoisted(() => vi.fn());
vi.mock('../apps/registry', () => ({ createAppWorker }));

const { AppHost } = await import('./app-host');

/** Minimal manifest — only the id matters to the host. */
function manifest(id = 'terminal'): AppManifest {
  return { id } as AppManifest;
}

interface FakeWorker {
  postMessage: (message: unknown, transfer?: ArrayBufferLike[]) => void;
  onerror: ((event: ErrorEvent) => void) | null;
  terminate: () => void;
}

function fakeWorker(): FakeWorker {
  return { postMessage: vi.fn(), onerror: null, terminate: vi.fn() };
}

let worker: FakeWorker;

beforeEach(() => {
  worker = fakeWorker();
  createAppWorker.mockReset();
  createAppWorker.mockReturnValue(worker as unknown as Worker);
});

describe('AppHost.launch', () => {
  it('spawns the worker for the manifest and transfers port2 to it', () => {
    const host = new AppHost();
    const handle = host.launch(manifest('snake'));
    expect(createAppWorker).toHaveBeenCalledWith('snake');
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    const [message, transfer] = vi.mocked(worker.postMessage).mock.calls[0] ?? [];
    // The worker receives the worker side of a fresh private MessageChannel.
    expect(message).toBeInstanceOf(MessagePort);
    expect(transfer).toEqual([message]);
    expect(handle.port).toBeInstanceOf(MessagePort);
    expect(handle.port).not.toBe(message);
    expect(handle.worker).toBe(worker as unknown as Worker);
  });

  it('installs an error handler on the worker', () => {
    const host = new AppHost();
    const handle = host.launch(manifest());
    expect(typeof handle.worker.onerror).toBe('function');
  });

  it('two launches get separate channels and workers', () => {
    const host = new AppHost();
    const a = host.launch(manifest('files'));
    const b = host.launch(manifest('files'));
    expect(createAppWorker).toHaveBeenCalledTimes(2);
    expect(a.port).not.toBe(b.port);
    expect(a.worker).toBe(b.worker); // mocked registry returns the same fake
  });
});

describe('AppHost crash reporting', () => {
  it('reports the error carried by the event', () => {
    const host = new AppHost();
    const report = vi.fn();
    host.setCrashHandler(report);
    host.launch(manifest('editor'));
    const boom = new Error('module failed to load');
    handleWorkerError({ error: boom, message: '' });
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ id: 'editor' }), boom);
  });

  it('falls back to the event message when no error object is present', () => {
    const host = new AppHost();
    const report = vi.fn();
    host.setCrashHandler(report);
    host.launch(manifest('editor'));
    handleWorkerError({ error: null, message: 'Script error.' });
    const [, error] = report.mock.calls[0] ?? [];
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('Script error.');
  });

  it('a launch without a crash handler swallows worker errors', () => {
    const host = new AppHost();
    host.launch(manifest());
    expect(() => handleWorkerError({ error: new Error('x'), message: '' })).not.toThrow();
  });

  it('setCrashHandler replaces the previous handler', () => {
    const host = new AppHost();
    const first = vi.fn();
    const second = vi.fn();
    host.setCrashHandler(first);
    host.setCrashHandler(second);
    host.launch(manifest());
    handleWorkerError({ error: new Error('x'), message: '' });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});

/** Fire the installed worker.onerror with a minimal ErrorEvent. */
function handleWorkerError(event: { error: unknown; message: string }): void {
  const handler = worker.onerror;
  if (handler === null) throw new Error('no error handler installed');
  handler({ error: event.error, message: event.message } as unknown as ErrorEvent);
}
