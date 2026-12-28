// Settings UI glue (main thread). The appearance controls (theme, wallpaper)
// are applied directly through the AppearanceManager the factory built this
// glue with — no worker round-trip, no new syscall. The storage section
// talks to the worker for usage numbers and the confirmed factory reset.

import type { Kernel } from '../../kernel/kernel';
import type { AppWindow } from '../../ui/window';
import type { AppearanceManager } from '../../ui/appearance';
import { WALLPAPERS, type ThemeMode } from '../../ui/appearance';

export interface SettingsGlueOptions {
  /** The settings worker's pid; storage actions are pushed back to it. */
  pid: number;
  /** The window to render into. */
  window: AppWindow;
  /** The kernel, used to push storage actions to the worker. */
  kernel: Kernel;
  /** The shared appearance manager; theme/wallpaper changes go straight here. */
  appearance: AppearanceManager;
}

const THEME_MODES: readonly ThemeMode[] = ['system', 'light', 'dark'];

// Cache names the upstream assistant code fills with model weights (English
// TTS, Danish TTS, sanoASR). The factory reset deletes them — they are
// re-downloaded on next use — and their size is shown separately from the
// VFS usage numbers.
const MODEL_CACHES = ['paradee-1.3', 'paradee-da-1', 'sanoasr-verified-models-v1'];

// localStorage keys owned by apps outside the VFS: the vendored Tetris game
// (vibetrisimo-*) and the future assistant (minimind.*). The factory reset
// sweeps them by prefix; keys that do not exist yet are simply no-ops.
const RESET_STORAGE_PREFIXES = ['vibetrisimo-', 'minimind.'];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export class SettingsGlue {
  private readonly pid: number;
  private readonly kernel: Kernel;
  private readonly appearance: AppearanceManager;
  private readonly themeButtons: Map<ThemeMode, HTMLButtonElement>;
  private readonly wallpaperButtons: Map<string, HTMLButtonElement>;
  private readonly usageLabel: HTMLElement;
  private readonly modelCacheLabel: HTMLElement;
  private readonly statusLabel: HTMLElement;

  constructor(options: SettingsGlueOptions) {
    this.pid = options.pid;
    this.kernel = options.kernel;
    this.appearance = options.appearance;

    const root = document.createElement('div');
    root.className = 'nova-settings';

    // ---------------------------------------------------------- appearance
    const appearanceSection = document.createElement('section');
    appearanceSection.className = 'nova-settings-section';
    const appearanceTitle = document.createElement('h2');
    appearanceTitle.className = 'nova-settings-title';
    appearanceTitle.textContent = 'Appearance';
    appearanceSection.append(appearanceTitle);

    const themeRow = document.createElement('div');
    themeRow.className = 'nova-settings-row';
    themeRow.setAttribute('role', 'group');
    themeRow.setAttribute('aria-label', 'Theme');
    this.themeButtons = new Map();
    for (const mode of THEME_MODES) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'nova-settings-choice';
      button.textContent = mode === 'system' ? 'System' : mode === 'light' ? 'Light' : 'Dark';
      button.setAttribute('aria-pressed', String(this.appearance.themeMode() === mode));
      button.addEventListener('click', () => this.applyTheme(mode));
      this.themeButtons.set(mode, button);
      themeRow.append(button);
    }

    const wallpaperRow = document.createElement('div');
    wallpaperRow.className = 'nova-settings-row';
    wallpaperRow.setAttribute('role', 'group');
    wallpaperRow.setAttribute('aria-label', 'Wallpaper');
    this.wallpaperButtons = new Map();
    for (const preset of WALLPAPERS) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'nova-settings-swatch';
      button.style.background = preset.css;
      button.setAttribute('aria-label', `Wallpaper: ${preset.name}`);
      button.setAttribute('aria-pressed', String(this.appearance.wallpaperId() === preset.id));
      button.addEventListener('click', () => this.applyWallpaper(preset.id));
      this.wallpaperButtons.set(preset.id, button);
      wallpaperRow.append(button);
    }

    appearanceSection.append(themeRow, wallpaperRow);

    // ------------------------------------------------------------- storage
    const storageSection = document.createElement('section');
    storageSection.className = 'nova-settings-section';
    const storageTitle = document.createElement('h2');
    storageTitle.className = 'nova-settings-title';
    storageTitle.textContent = 'Storage';
    this.usageLabel = document.createElement('div');
    this.usageLabel.className = 'nova-settings-usage';
    this.usageLabel.textContent = 'Reading usage…';
    const resetButton = document.createElement('button');
    resetButton.type = 'button';
    resetButton.className = 'nova-settings-danger';
    resetButton.textContent = 'Reset everything';
    resetButton.addEventListener('click', () => this.kernel.push(this.pid, 'ui', { kind: 'reset' }));
    // The model caches live in the browser's Cache Storage, outside the VFS
    // the worker measures — the glue sums their entries itself.
    this.modelCacheLabel = document.createElement('div');
    this.modelCacheLabel.className = 'nova-settings-model-cache';
    this.modelCacheLabel.textContent = 'Reading model cache…';
    storageSection.append(storageTitle, this.usageLabel, this.modelCacheLabel, resetButton);

    this.statusLabel = document.createElement('div');
    this.statusLabel.className = 'nova-settings-status';
    this.statusLabel.setAttribute('aria-live', 'polite');

    root.append(appearanceSection, storageSection, this.statusLabel);
    options.window.body.append(root);
  }

  /** AppGlue entry point: usage numbers, reset outcome or a status line. */
  handle(payload: unknown): void {
    if (typeof payload !== 'object' || payload === null) return;
    const message = payload as { kind?: unknown; usage?: unknown; quota?: unknown; reported?: unknown; message?: unknown; level?: unknown };
    switch (message.kind) {
      case 'usage': {
        const usage = typeof message.usage === 'number' ? message.usage : 0;
        const quota = typeof message.quota === 'number' ? message.quota : 0;
        const reported = message.reported === true;
        this.usageLabel.textContent = reported
          ? `${formatBytes(usage)} used of ${formatBytes(quota)} quota`
          : `${formatBytes(usage)} used`;
        void this.reportModelCache();
        return;
      }
      case 'reset-done':
        // The worker wiped the VFS and kv stores; the glue sweeps the state
        // that lives outside them: the apps' localStorage keys and the model
        // caches. Then reload the appearance defaults, re-apply, refresh the
        // pressed states and the usage numbers.
        this.clearAppStorage();
        void this.clearModelCaches();
        void this.appearance.load();
        this.syncPressed();
        this.setStatus('NovaOS was reset. The standard layout will be recreated on next access.', 'info');
        this.kernel.push(this.pid, 'ui', { kind: 'usage' });
        return;
      case 'status': {
        const level = message.level === 'error' ? 'error' : 'info';
        this.setStatus(typeof message.message === 'string' ? message.message : '', level);
        return;
      }
      default:
        return;
    }
  }

  private applyTheme(mode: ThemeMode): void {
    this.appearance.setTheme(mode);
    this.syncPressed();
  }

  private applyWallpaper(id: string): void {
    this.appearance.setWallpaper(id);
    this.syncPressed();
  }

  /** Re-sync every pressed state from the (possibly reloaded) manager. */
  private syncPressed(): void {
    const theme = this.appearance.themeMode();
    for (const [mode, button] of this.themeButtons) {
      button.setAttribute('aria-pressed', String(mode === theme));
    }
    const wallpaper = this.appearance.wallpaperId();
    for (const [id, button] of this.wallpaperButtons) {
      button.setAttribute('aria-pressed', String(id === wallpaper));
    }
  }

  private setStatus(text: string, level: 'info' | 'error'): void {
    this.statusLabel.textContent = text;
    this.statusLabel.dataset.level = level;
  }

  /** Remove every localStorage key owned by an app outside the VFS. */
  private clearAppStorage(): void {
    const doomed: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key !== null && RESET_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix))) doomed.push(key);
    }
    for (const key of doomed) localStorage.removeItem(key);
  }

  /** Delete the model caches, then re-measure (they come back empty). */
  private async clearModelCaches(): Promise<void> {
    await Promise.all(MODEL_CACHES.map((name) => caches.delete(name)));
    await this.reportModelCache();
  }

  /**
   * Sum the bytes sitting in the model caches. Caches that do not exist are
   * skipped (never created just to measure); an entry's size comes from its
   * Content-Length header, with the blob size as the fallback.
   */
  private async reportModelCache(): Promise<void> {
    try {
      const names = await caches.keys();
      let total = 0;
      for (const name of names) {
        if (!MODEL_CACHES.includes(name)) continue;
        const cache = await caches.open(name);
        const entries = await cache.matchAll();
        for (const response of entries) {
          const declared = response.headers.get('content-length');
          total += declared !== null ? Number(declared) || 0 : (await response.blob()).size;
        }
      }
      this.modelCacheLabel.textContent = total === 0
        ? 'Model cache: empty'
        : `Model cache: ${formatBytes(total)}`;
    } catch {
      this.modelCacheLabel.textContent = 'Model cache: unavailable';
    }
  }
}
