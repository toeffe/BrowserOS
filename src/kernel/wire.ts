// Wire protocol for the single MessagePort between a process and the kernel.
// Every message is a discriminated union on `kind`.

import type { ErrorCode, SyscallFailure } from './errors';
import type { ProcessInfo } from './syscalls';

export type Signal = 'SIGTERM' | 'SIGKILL';

export type { ErrorCode, SyscallFailure };

/** Push topics the kernel can send to a process at any time. */
export type PushTopic = 'fs' | 'proc' | 'ui' | 'ai';

export interface FsChangeEvent {
  path: string;
  op: 'create' | 'delete' | 'modify' | 'move';
}

export type WorkerMessage =
  /**
   * Kernel -> worker: the process exists. `args` are the launch arguments the
   * launcher supplied (e.g. which file to open); init is always the first
   * message on the port, so delivery is race-free.
   */
  | { kind: 'init'; pid: number; args?: Record<string, unknown> }
  /** Worker -> kernel: logic is loaded and ready. */
  | { kind: 'ready' }
  /** Worker -> kernel: syscall request. Kernel -> worker: kernel-initiated call (e.g. ping). */
  | { kind: 'syscall'; id: number; method: string; params: Record<string, unknown> }
  /** Kernel -> worker: reply to a syscall request. */
  | { kind: 'sysreply'; id: number; ok: true; value: unknown }
  | { kind: 'sysreply'; id: number; ok: false; error: SyscallFailure }
  /** Kernel -> worker: signal delivery. */
  | { kind: 'signal'; signal: Signal }
  /** Kernel -> worker: asynchronous event (file change, etc.). */
  | { kind: 'push'; topic: PushTopic; payload: unknown }
  /** App-specific traffic between the worker and its main-thread UI glue. */
  | { kind: 'app'; payload: unknown };

/** Everything a process can see about itself and others (via proc.ps). */
export type ProcessSnapshot = ProcessInfo[];

export interface WorkerScope {
  postMessage(message: WorkerMessage): void;
  onmessage: ((event: MessageEvent) => void) | null;
}

/**
 * Narrow, typed view of the worker global scope. Worker code must not rely on
 * DOM types; this is the only surface it uses.
 */
export function workerScope(): WorkerScope {
  return globalThis as unknown as WorkerScope;
}