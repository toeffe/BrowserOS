// Appearance: theme mode (system/light/dark) and wallpaper preset, persisted
// in the kv store under one key. Applying a theme means setting a data
// attribute on <html>; the CSS in base.css decides the variables per mode
// (the media query covers "system", the attribute overrides it). Wallpapers
// are CSS gradient presets selected by a data attribute on the desktop
// surface — no image assets, fully offline.

import type { FsStore } from '../fs/store';
import type { ThemeMode } from '../kernel/syscalls';

// ThemeMode lives in kernel/syscalls.ts (the ui.appearance syscall reports
// it); re-exported here so existing consumers keep importing from appearance.
export type { ThemeMode };

const APPEARANCE_KEY = 'appearance';

const THEME_ORDER: readonly ThemeMode[] = ['system', 'light', 'dark'];

/** The next mode in the cycle, used by the taskbar button and Settings. */
export function nextTheme(mode: ThemeMode): ThemeMode {
  const index = THEME_ORDER.indexOf(mode);
  return THEME_ORDER[(index + 1) % THEME_ORDER.length] as ThemeMode;
}

export interface WallpaperPreset {
  id: string;
  name: string;
  /** CSS background shorthand applied to the desktop surface. */
  css: string;
}

export const WALLPAPERS: readonly WallpaperPreset[] = [
  {
    id: 'grid',
    name: 'Grid',
    css:
      'linear-gradient(30deg, transparent 22px, color-mix(in srgb, var(--accent) 7%, transparent) 23px),' +
      'linear-gradient(-30deg, transparent 22px, color-mix(in srgb, var(--accent) 7%, transparent) 23px),' +
      'linear-gradient(var(--bg), var(--bg))',
  },
  {
    id: 'dusk',
    name: 'Dusk',
    css: 'linear-gradient(160deg, #2b2d42 0%, #4a4e69 45%, #9a8c98 100%)',
  },
  {
    id: 'dawn',
    name: 'Dawn',
    css: 'linear-gradient(160deg, #fdf0e5 0%, #f6d4c2 45%, #e8b7a8 100%)',
  },
  {
    id: 'meadow',
    name: 'Meadow',
    css: 'linear-gradient(160deg, #eef3ea 0%, #cfe3d3 45%, #9dc4ab 100%)',
  },
];

export function isWallpaperId(id: string): boolean {
  return WALLPAPERS.some((preset) => preset.id === id);
}

export interface AppearanceManagerOptions {
  store: FsStore;
}

export class AppearanceManager {
  private readonly store: FsStore;
  private theme: ThemeMode = 'system';
  private wallpaper: string = 'dusk';
  private readonly listeners = new Set<() => void>();

  constructor(options: AppearanceManagerOptions) {
    this.store = options.store;
  }

  /**
   * Notified after every apply (theme/wallpaper change). The desktop uses
   * this to re-apply the wallpaper gradient to its surface. Returns an
   * unsubscribe function; one broken listener never breaks the others.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Load persisted appearance and apply it. Call before mounting the desktop. */
  async load(): Promise<void> {
    const raw = await this.store.kvGet(APPEARANCE_KEY);
    if (raw !== null && typeof raw === 'object') {
      const record = raw as { theme?: unknown; wallpaper?: unknown };
      if (record.theme === 'system' || record.theme === 'light' || record.theme === 'dark') {
        this.theme = record.theme;
      }
      if (typeof record.wallpaper === 'string' && isWallpaperId(record.wallpaper)) {
        this.wallpaper = record.wallpaper;
      }
    }
    this.apply();
  }

  themeMode(): ThemeMode {
    return this.theme;
  }

  wallpaperId(): string {
    return this.wallpaper;
  }

  /** Cycle to the next theme mode and persist. Returns the new mode. */
  cycleTheme(): ThemeMode {
    this.theme = nextTheme(this.theme);
    this.apply();
    void this.persist();
    return this.theme;
  }

  /** Set an explicit mode ("system" removes the override). Persists. */
  setTheme(mode: ThemeMode): void {
    this.theme = mode;
    this.apply();
    void this.persist();
  }

  /** Switch wallpaper; unknown ids are ignored (defensive against stale kv). */
  setWallpaper(id: string): void {
    if (!isWallpaperId(id)) return;
    this.wallpaper = id;
    this.apply();
    void this.persist();
  }

  private apply(): void {
    const root = document.documentElement;
    if (this.theme === 'system') {
      root.removeAttribute('data-theme');
    } else {
      root.dataset.theme = this.theme;
    }
    // Wallpapers are applied by the desktop surface reading this value.
    root.dataset.wallpaper = this.wallpaper;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        console.error('appearance listener failed', error);
      }
    }
  }

  private async persist(): Promise<void> {
    try {
      await this.store.kvSet(APPEARANCE_KEY, { theme: this.theme, wallpaper: this.wallpaper });
    } catch (error) {
      console.error('failed to persist appearance', error);
    }
  }
}
