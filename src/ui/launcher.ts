// The app launcher: a search panel opened from the taskbar's launcher button.
// A search input filters the registry through `filterApps` (pure logic, unit
// tested); results are buttons — icon, name, description — that launch the app
// when activated. Opening focuses the input; Escape or a click outside the
// panel (but not on the launcher button itself, whose click toggles it) closes
// it. Keyboard users Tab from the input straight into the results.

import { filterApps } from './search';
import type { AppManifest } from '../kernel/syscalls';

export interface LauncherOptions {
  apps: readonly AppManifest[];
  onLaunch(appId: string): void;
  /** The taskbar's launcher button; clicks on it must not count as outside. */
  launcherButton?: HTMLButtonElement;
}

export class Launcher {
  private readonly options: LauncherOptions;
  private panel: HTMLElement | undefined;
  private input: HTMLInputElement | undefined;
  private grid: HTMLElement | undefined;
  private empty: HTMLElement | undefined;
  private outsideListener: ((event: PointerEvent) => void) | undefined;
  private query = '';

  constructor(options: LauncherOptions) {
    this.options = options;
  }

  mount(parent: HTMLElement): void {
    const panel = document.createElement('section');
    panel.className = 'nova-launcher';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'App launcher');
    panel.hidden = true;

    const input = document.createElement('input');
    input.type = 'search';
    input.className = 'nova-launcher-search';
    input.placeholder = 'Search apps…';
    input.setAttribute('aria-label', 'Search apps');
    input.autocomplete = 'off';
    input.addEventListener('input', () => {
      this.query = input.value;
      this.render();
    });
    panel.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        this.close();
      }
    });

    const grid = document.createElement('div');
    grid.className = 'nova-launcher-grid';
    grid.setAttribute('role', 'list');

    const empty = document.createElement('p');
    empty.className = 'nova-launcher-empty';
    empty.hidden = true;

    panel.append(input, grid, empty);
    parent.append(panel);
    this.panel = panel;
    this.input = input;
    this.grid = grid;
    this.empty = empty;
    this.render();
  }

  isOpen(): boolean {
    return this.panel !== undefined && !this.panel.hidden;
  }

  toggle(): void {
    if (this.isOpen()) {
      this.close();
    } else {
      this.open();
    }
  }

  open(): void {
    const panel = this.panel;
    const input = this.input;
    if (panel === undefined || input === undefined) return;
    this.query = input.value;
    this.render();
    panel.hidden = false;
    input.focus();
    // Clicks outside the panel close it — except on the launcher button,
    // whose own click handler toggles (closing) the panel.
    this.outsideListener = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panel.contains(target)) return;
      const button = this.options.launcherButton;
      if (button !== undefined && (button === target || button.contains(target))) return;
      this.close();
    };
    document.addEventListener('pointerdown', this.outsideListener, true);
  }

  close(): void {
    const panel = this.panel;
    if (panel === undefined || panel.hidden) return;
    panel.hidden = true;
    if (this.outsideListener !== undefined) {
      document.removeEventListener('pointerdown', this.outsideListener, true);
      this.outsideListener = undefined;
    }
  }

  private render(): void {
    const grid = this.grid;
    const empty = this.empty;
    if (grid === undefined || empty === undefined) return;
    const matches = filterApps(this.options.apps, this.query);
    grid.replaceChildren();
    for (const app of matches) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'nova-launcher-item';
      button.dataset.appId = app.id;
      const icon = document.createElement('span');
      icon.className = 'item-icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = app.icon;
      const text = document.createElement('span');
      text.className = 'item-text';
      const name = document.createElement('span');
      name.className = 'item-name';
      name.textContent = app.name;
      const description = document.createElement('span');
      description.className = 'item-description';
      description.textContent = app.description;
      text.append(name, description);
      button.append(icon, text);
      button.addEventListener('click', () => this.options.onLaunch(app.id));
      grid.append(button);
    }
    const searching = this.query.trim().length > 0;
    empty.hidden = matches.length > 0 || !searching;
    if (empty.hidden === false) {
      empty.textContent = `No apps match “${this.query.trim()}”.`;
    }
  }
}
