// Service contracts. Every kernel service implements `handle`, which the
// gateway routes syscalls to after the permission check passes. Services are
// plain objects: the kernel does not own their internals, and unit tests can
// substitute fakes.

import type { AppManifest, NotifyNotification } from './syscalls';

/**
 * Who is making a syscall. The gateway hands it to services that need caller
 * identity — the VFS uses it so fs.watch can bind a watch to a pid and the
 * kernel can push change events back to exactly that process.
 */
export interface CallContext {
  pid: number;
  manifest: AppManifest;
}

export interface SystemService {
  /**
   * Handle one syscall. `context` identifies the calling process; services
   * that do not need it may ignore it (and test fakes may omit the parameter
   * entirely — TypeScript allows fewer parameters on the implementation).
   */
  handle(method: string, params: Record<string, unknown>, context?: CallContext): Promise<unknown>;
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
  /** The AI service (phase 3): engines on the main thread, results via 'ai' pushes. */
  ai?: SystemService;
}

export type { NotifyNotification };