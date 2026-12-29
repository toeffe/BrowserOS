// Shared unsaved-changes registry (docs/INTEGRATION_PLAN.md §4.3). The Text
// Editor glue reports per-path dirty state here as the user types and as
// saves settle; main.ts relays the changes to the assistant worker, which
// keeps a synchronous mirror so a write to a file with unsaved edits can
// warn before overwriting. The tracker itself is pure state — no DOM, no
// kernel — so it unit-tests on its own.

export type DirtyListener = (path: string, dirty: boolean) => void;

export class EditorDirtyTracker {
  private readonly dirty = new Map<string, boolean>();
  private readonly listeners = new Set<DirtyListener>();

  /** Record one path's dirty state; notifies only on an actual change. */
  set(path: string, dirty: boolean): void {
    if ((this.dirty.get(path) ?? false) === dirty) return;
    if (dirty) this.dirty.set(path, true);
    else this.dirty.delete(path);
    // Copy before iterating: a listener may unsubscribe during dispatch.
    for (const listener of [...this.listeners]) listener(path, dirty);
  }

  /** True when the tracker holds unsaved changes at `path`. */
  isDirty(path: string): boolean {
    return this.dirty.get(path) === true;
  }

  /** Every path currently holding unsaved changes (for late subscribers). */
  dirtyPaths(): string[] {
    return [...this.dirty.keys()];
  }

  /** Subscribe to changes; the returned function unsubscribes. */
  onChange(listener: DirtyListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
