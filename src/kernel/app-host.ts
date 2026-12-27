// Boots app workers. Every app is a module Web Worker; the host creates a
// MessageChannel, starts the worker from the app registry, transfers the
// worker side of the port, and reports crashes back to the kernel. The
// kernel keeps the main-thread side (AppHandle.port) and terminates the
// Worker object on kill/exit.

import { createAppWorker } from '../apps/registry';
import type { AppManifest } from '../kernel/syscalls';

export interface AppHandle {
  /** The Worker object; the kernel terminates it on kill/exit. */
  worker: Worker;
  /** Kernel side of the process's private MessagePort. */
  port: MessagePort;
}

export type CrashReport = (manifest: AppManifest, error: unknown) => void;

export class AppHost {
  private onCrash: CrashReport | null = null;

  setCrashHandler(report: CrashReport): void {
    this.onCrash = report;
  }

  launch(manifest: AppManifest): AppHandle {
    const worker = createAppWorker(manifest.id);
    const channel = new MessageChannel();
    worker.onerror = (event: ErrorEvent) => {
      const error = event.error ?? new Error(event.message);
      this.onCrash?.(manifest, error);
    };
    // Hand the worker its private port; the kernel posts `init` over it next.
    worker.postMessage(channel.port2, [channel.port2]);
    return { worker, port: channel.port1 };
  }
}
