// Layout persistence tests against the in-memory store: validation on load,
// debounced saves (latest snapshot wins), and immediate saves.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { LayoutStore } from './layout';
import { MemoryStore } from '../fs/store';
import type { FsStore } from '../fs/store';

function entry(appId: string, x = 0, y = 0): {
  appId: string;
  rect: { x: number; y: number; w: number; h: number };
  minimized: boolean;
  maximized: boolean;
} {
  return { appId, rect: { x, y, w: 400, h: 300 }, minimized: false, maximized: false };
}

describe('LayoutStore', () => {
  let store: MemoryStore;
  let layout: LayoutStore;

  beforeEach(() => {
    store = new MemoryStore();
    layout = new LayoutStore({ store });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns an empty layout when nothing was saved', async () => {
    expect(await layout.load()).toEqual([]);
  });

  it('round-trips entries through saveNow/load', async () => {
    const entries = [entry('terminal', 20, 30), entry('files', 120, 90)];
    await layout.saveNow(entries);
    expect(await layout.load()).toEqual(entries);
  });

  it('drops malformed entries on load', async () => {
    await store.kvSet('layout', [
      entry('good'),
      'nonsense',
      { appId: 42 },
      { appId: 'bad-rect', rect: { x: '0', y: 0, w: 10, h: 10 }, minimized: false, maximized: false },
    ]);
    const loaded = await layout.load();
    expect(loaded.map((item) => item.appId)).toEqual(['good']);
  });

  it('debounces scheduled saves and keeps only the latest snapshot', async () => {
    vi.useFakeTimers();
    layout.scheduleSave([entry('a')]);
    layout.scheduleSave([entry('a'), entry('b')]);
    layout.scheduleSave([entry('a'), entry('b'), entry('c')]);
    // Nothing has been written yet.
    expect(await store.kvGet('layout')).toBeNull();
    await vi.advanceTimersByTimeAsync(400);
    const saved = await store.kvGet('layout') as Array<{ appId: string }>;
    expect(saved.map((item) => item.appId)).toEqual(['a', 'b', 'c']);
  });

  it('saveNow cancels a pending scheduled save', async () => {
    vi.useFakeTimers();
    layout.scheduleSave([entry('stale')]);
    await layout.saveNow([entry('fresh')]);
    await vi.advanceTimersByTimeAsync(1000);
    const saved = await store.kvGet('layout') as Array<{ appId: string }>;
    expect(saved.map((item) => item.appId)).toEqual(['fresh']);
  });

  it('a failing store does not break the boot path', async () => {
    const broken = {
      kvGet: async () => null,
      kvSet: async () => {
        throw new Error('disk full');
      },
    } as unknown as FsStore;
    const fragile = new LayoutStore({ store: broken });
    await expect(fragile.saveNow([entry('x')])).resolves.toBeUndefined();
  });
});
