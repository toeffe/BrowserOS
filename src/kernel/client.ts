// The worker-side syscall client. Every app worker creates one client, which
// attaches to the MessagePort the kernel transfers at boot and exposes typed
// syscall calls. The client also answers kernel-initiated calls (liveness
// pings) and delivers signals/push events to app-registered handlers.

import { SyscallError } from './errors';
import type { SyscallFailure } from './errors';
import { workerScope } from './wire';
import type { WorkerMessage } from './wire';

export interface ClientHandlers {
  /**
   * Kernel assigned our pid (always the first message after port attach).
   * `args` are the launch arguments the launcher supplied (undefined when the
   * app was started without any).
   */
  onInit?: (pid: number, args?: Record<string, unknown>) => void;
  /** SIGTERM/SIGKILL delivery. Apps should start winding down here. */
  onSignal?: (signal: 'SIGTERM' | 'SIGKILL') => void;
  /** Asynchronous kernel push (fs changes, etc.). */
  onPush?: (topic: string, payload: unknown) => void;
  /**
   * Application traffic from the main-thread UI glue (`kind: 'app'`, topic
   * 'ui' pushes): user input, window geometry, focus changes.
   */
  onHost?: (payload: unknown) => void;
  /** Kernel-initiated syscall (liveness ping). Return value is the reply. */
  onKernelCall?: (method: string, params: Record<string, unknown>) => Promise<unknown> | unknown;
}

export interface SyscallClient {
  /** Invoke a syscall and await the kernel's reply. Rejects with SyscallError. */
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  /** Fire-and-forget message to the kernel (e.g. sys.exit). */
  post(message: WorkerMessage): void;
  /** Tell the kernel our logic is loaded and we can serve syscalls. */
  markReady(): void;
  /** Our pid; 0 until the kernel's init message arrives. */
  pid(): number;
  /** Install lifecycle handlers. Call before markReady(). */
  configure(handlers: ClientHandlers): void;
}

/**
 * Create a client bound to this worker's scope. Call exactly once per worker,
 * at module top level, before any await or busy work.
 */
export function createClient(): SyscallClient {
  const scope = workerScope();
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: SyscallError) => void }>();
  let nextId = 1;
  let currentPid = 0;
  let port: MessagePort | null = null;
  let handlers: ClientHandlers = {};

  function handleIncoming(message: WorkerMessage): void {
    switch (message.kind) {
      case 'init': {
        currentPid = message.pid;
        handlers.onInit?.(message.pid, message.args);
        return;
      }
      case 'sysreply': {
        const entry = pending.get(message.id);
        if (entry === undefined) return; // stale reply for a call we already dropped
        pending.delete(message.id);
        if (message.ok) {
          entry.resolve(message.value);
        } else {
          entry.reject(new SyscallError(message.error.code, message.error.message));
        }
        return;
      }
      case 'signal': {
        handlers.onSignal?.(message.signal);
        return;
      }
      case 'push': {
        if (message.topic === 'ui') {
          // UI glue traffic is routed to the app's host handler; everything
          // else (fs/proc) goes to the generic push handler.
          handlers.onHost?.(message.payload);
        } else {
          handlers.onPush?.(message.topic, message.payload);
        }
        return;
      }
      case 'syscall': {
        // Kernel-initiated call: answer it on the same port.
        void answerKernelCall(message.id, message.method, message.params);
        return;
      }
      case 'app':
        // Worker-originated; the kernel only forwards these outward.
        return;
      case 'ready':
        return;
    }
  }

  async function answerKernelCall(id: number, method: string, params: Record<string, unknown>): Promise<void> {
    if (port === null) return;
    if (handlers.onKernelCall === undefined) {
      port.postMessage({
        kind: 'sysreply',
        id,
        ok: false,
        error: { code: 'EBUSY', message: `app does not handle kernel call "${method}"` },
      });
      return;
    }
    try {
      const value = await handlers.onKernelCall(method, params);
      port.postMessage({ kind: 'sysreply', id, ok: true, value });
    } catch (error) {
      const failure: SyscallFailure = SyscallError.from(error);
      port.postMessage({ kind: 'sysreply', id, ok: false, error: { code: failure.code, message: failure.message } });
    }
  }

  // The kernel transfers the port to us with a single bootstrap message;
  // everything else flows over that port.
  scope.onmessage = (event: MessageEvent) => {
    const transferred = event.ports[0];
    if (transferred === undefined) return;
    port = transferred;
    port.onmessage = (inner: MessageEvent) => {
      handleIncoming(inner.data as WorkerMessage);
    };
    port.start();
  };

  return {
    call(method: string, params: Record<string, unknown>): Promise<unknown> {
      if (port === null) {
        return Promise.reject(new SyscallError('EIO', 'syscall client is not attached to a kernel port'));
      }
      const id = nextId;
      nextId += 1;
      const promise = new Promise<unknown>((resolve, reject) => {
        pending.set(id, { resolve, reject });
      });
      port.postMessage({ kind: 'syscall', id, method, params });
      return promise;
    },
    post(message: WorkerMessage): void {
      port?.postMessage(message);
    },
    markReady(): void {
      port?.postMessage({ kind: 'ready' });
    },
    pid(): number {
      return currentPid;
    },
    configure(next: ClientHandlers): void {
      handlers = next;
    },
  };
}
