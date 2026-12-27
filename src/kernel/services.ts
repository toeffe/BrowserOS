// Service contracts. Every kernel service implements `handle`, which the
// gateway routes syscalls to after the permission check passes. Services are
// plain objects: the kernel does not own their internals, and unit tests can
// substitute fakes.

import type { NotifyNotification } from './syscalls';

export interface SystemService {
  handle(method: string, params: Record<string, unknown>): Promise<unknown>;
}

export interface StorageUsage {
  usage: number;
  quota: number;
  /** False when the browser does not report storage estimates. */
  reported: boolean;
}

export interface KernelServices {
  /** Optional until the VFS is wired (phase 2+). Missing service => ENOSYS. */
  fs?: SystemService;
  notify?: SystemService;
  storage?: SystemService;
  ui?: SystemService;
}

export type { NotifyNotification };