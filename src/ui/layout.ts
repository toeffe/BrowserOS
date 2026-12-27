// Window-layout persistence. The desktop records which apps were open at
// shutdown, with each window's geometry and minimize/maximize state, under
// the kv key "layout". On the next boot the desktop restores exactly that
// scene. Saves are debounced (state changes fire constantly during drags),
// and the latest snapshot always wins — a save in flight is superseded by
// the newest one.

import type { FsStore } from '../fs/store';
import type { WindowRect } from './window';

const LAYOUT_KEY = 'layout';
const SAVE_DEBOUNCE_MS = 400;

export interface LayoutEntry {
  appId: string;
  rect: WindowRect;
  minimized: boolean;
  maximized: boolean;
}

function isFiniteNumber(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value);
}

function isLayoutEntry(value: unknown): value is LayoutEntry {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (typeof record['appId'] !== 'string') return false;
  const rect = record['rect'] as Record<string, unknown> | undefined;
  if (rect === undefined || typeof rect !== 'object') return false;
  if (
    !isFiniteNumber(rect['x']) ||
    !isFiniteNumber(rect['y']) ||
    !isFiniteNumber(rect['w']) ||
    !isFiniteNumber(rect['h'])
  ) {
    return false;
  }
  return typeof record['minimized'] === 'boolean' && typeof record['maximized'] === 'boolean';
}

export class LayoutStore {
  private readonly store: FsStore;
  private timer: number | undefined;
  private pending: LayoutEntry[] | undefined;

  constructor(options: { store: FsStore }) {
    this.store = options.store;
  }

  /**
   * The saved layout, best-effort: anything that does not parse as a
   * LayoutEntry is dropped (stale or corrupt data must never block boot).
   */
  async load(): Promise<LayoutEntry[]> {
    const raw = await this.store.kvGet(LAYOUT_KEY);
    if (!Array.isArray(raw)) return [];
    return raw.filter((entry): entry is LayoutEntry => isLayoutEntry(entry));
  }

  /** Debounced save: the most recent snapshot wins. */
  scheduleSave(entries: readonly LayoutEntry[]): void {
    this.pending = [...entries];
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const snapshot = this.pending ?? [];
      this.pending = undefined;
      void this.saveNow(snapshot);
    }, SAVE_DEBOUNCE_MS);
  }

  /** Save immediately (used at pagehide, where the debounce would be lost). */
  async saveNow(entries: readonly LayoutEntry[]): Promise<void> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.pending = undefined;
    }
    try {
      await this.store.kvSet(LAYOUT_KEY, [...entries]);
    } catch (error) {
      console.error('failed to persist layout', error);
    }
  }
}