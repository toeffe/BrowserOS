// A small typed event bus. The kernel emits lifecycle and filesystem events;
// the window manager, notification system and file-watching apps subscribe.

export interface KernelEventMap {
  'process:started': { pid: number; owner: string };
  'process:exited': { pid: number; owner: string; code?: number; error?: string };
  'process:hung': { pid: number; owner: string };
  'process:resumed': { pid: number; owner: string };
  'fs:changed': { path: string; op: 'create' | 'delete' | 'modify' | 'move' };
  'notify:posted': { title: string; message: string; level: 'info' | 'warn' | 'error' };
  /**
   * A push from the ai service for one process (docs/INTEGRATION_PLAN.md §3).
   * main.ts forwards these to `kernel.push(pid, 'ai', payload)`; pid 0 (the
   * dev/test bridge) is mirrored onto `window.novaos` instead.
   */
  'ai:push': { pid: number; payload: unknown };
}

export type EventHandler<K extends keyof KernelEventMap> = (payload: KernelEventMap[K]) => void;

/**
 * Internally we keep every handler set under one loose payload type; the
 * typed `subscribe`/`emit` signatures are the contract callers see. `never`
 * as the parameter type accepts any concrete handler, so no casts leak.
 */
type AnyHandler = (payload: never) => void;

export class EventBus {
  private readonly handlers: { [K in keyof KernelEventMap]?: Set<AnyHandler> } = {};

  subscribe<K extends keyof KernelEventMap>(type: K, handler: EventHandler<K>): () => void {
    const set = this.handlers[type] ?? new Set<AnyHandler>();
    this.handlers[type] = set;
    set.add(handler);
    return () => {
      set.delete(handler);
    };
  }

  emit<K extends keyof KernelEventMap>(type: K, payload: KernelEventMap[K]): void {
    const set = this.handlers[type];
    if (set === undefined) return;
    // Copy before iterating: handlers may unsubscribe during dispatch.
    for (const handler of [...set]) {
      try {
        (handler as EventHandler<K>)(payload);
      } catch (error) {
        // One broken subscriber must not break the others.
        console.error(`event handler for "${type}" failed`, error);
      }
    }
  }
}