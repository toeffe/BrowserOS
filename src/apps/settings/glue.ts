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
    storageSection.append(storageTitle, this.usageLabel, resetButton);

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
        return;
      }
      case 'reset-done':
        // The kv store (with the appearance record) was wiped: reload the
        // defaults and re-apply, then refresh the pressed states.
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
}
