// The shared unsaved-changes registry (plan §4.3): the editor reports per
// path, late subscribers (the assistant's first launch) can read the current
// state, and listeners only fire on actual changes.

import { describe, expect, it, vi } from 'vitest';
import { EditorDirtyTracker } from './dirty';

describe('EditorDirtyTracker', () => {
  it('starts clean and reports nothing for unknown paths', () => {
    const tracker = new EditorDirtyTracker();
    expect(tracker.isDirty('/home/user/a.txt')).toBe(false);
    expect(tracker.dirtyPaths()).toEqual([]);
  });

  it('records dirty state per path', () => {
    const tracker = new EditorDirtyTracker();
    tracker.set('/a', true);
    tracker.set('/b', true);
    expect(tracker.isDirty('/a')).toBe(true);
    expect(tracker.isDirty('/b')).toBe(true);
    tracker.set('/a', false);
    expect(tracker.isDirty('/a')).toBe(false);
    expect(tracker.isDirty('/b')).toBe(true);
    expect(tracker.dirtyPaths()).toEqual(['/b']);
  });

  it('notifies only on actual changes', () => {
    const tracker = new EditorDirtyTracker();
    const listener = vi.fn();
    tracker.onChange(listener);
    tracker.set('/a', true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith('/a', true);
    tracker.set('/a', true); // same state again: silent
    expect(listener).toHaveBeenCalledTimes(1);
    tracker.set('/a', false);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenLastCalledWith('/a', false);
  });

  it('notifies every listener and unsubscribes cleanly', () => {
    const tracker = new EditorDirtyTracker();
    const first = vi.fn();
    const second = vi.fn();
    const unsubscribe = tracker.onChange(first);
    tracker.onChange(second);
    tracker.set('/a', true);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    unsubscribe();
    tracker.set('/a', false);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
  });

  it('survives a listener that unsubscribes during dispatch', () => {
    const tracker = new EditorDirtyTracker();
    const selfOut = vi.fn((_path: string, _dirty: boolean): void => unsubscribeSelf());
    let unsubscribeSelf = (): void => undefined;
    const other = vi.fn();
    unsubscribeSelf = tracker.onChange((path, dirty) => {
      selfOut(path, dirty);
      tracker.set('/a', false); // re-entrant change while dispatching
    });
    tracker.onChange(other);
    tracker.set('/a', true);
    expect(selfOut).toHaveBeenCalledWith('/a', true);
    expect(other).toHaveBeenCalledTimes(2); // once for dirty, once for clean
    expect(tracker.isDirty('/a')).toBe(false);
  });
});
