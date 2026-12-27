// The context menu: one reusable, absolutely-positioned overlay built from
// plain <button role="menuitem"> elements. Opening focuses the first enabled
// item so arrow keys and Enter work immediately; Escape closes, clicking
// outside closes, and the position is clamped so the menu never hangs off
// the viewport. Focus is restored to whatever was focused before opening,
// which is what keyboard users expect from a transient popup.

export interface MenuItem {
  label: string;
  action: () => void;
  disabled?: boolean;
}

export interface ContextMenuOptions {
  /** The element the menu is appended to (positioned against it). */
  root: HTMLElement;
}

export class ContextMenu {
  private readonly root: HTMLElement;
  private element: HTMLElement;
  private items: MenuItem[] = [];
  private open = false;
  private opener: HTMLElement | null = null;
  private onOutside: ((event: PointerEvent) => void) | undefined;

  constructor(options: ContextMenuOptions) {
    this.root = options.root;
    const menu = document.createElement('div');
    menu.className = 'nova-menu';
    menu.setAttribute('role', 'menu');
    menu.hidden = true;
    // Escape anywhere while the menu is open closes it; the desktop also
    // routes Escape, but the menu owns its own keyboard lifecycle.
    menu.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        this.close();
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        this.moveSelection(event.key === 'ArrowDown' ? 1 : -1);
      }
    });
    menu.addEventListener('pointerdown', (event) => {
      // Clicks inside the menu do not count as "outside".
      if (event.target instanceof Node && menu.contains(event.target)) return;
      this.close();
    });
    // The menu lives in the DOM from construction; `hidden` decides visibility.
    this.root.append(menu);
    this.element = menu;
  }

  get isOpen(): boolean {
    return this.open;
  }

  /** Show the menu at viewport coordinates, built from `items`. */
  openAt(x: number, y: number, items: readonly MenuItem[]): void {
    this.close();
    this.items = [...items];
    this.element.replaceChildren();
    for (const item of this.items) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'nova-menu-item';
      button.setAttribute('role', 'menuitem');
      button.textContent = item.label;
      if (item.disabled === true) {
        button.disabled = true;
      }
      button.addEventListener('click', () => {
        this.close();
        item.action();
      });
      this.element.append(button);
    }
    // Position: clamp so the menu stays fully inside the viewport.
    const estimatedWidth = 220;
    const maxWidth = window.innerWidth - 8;
    const left = Math.max(4, Math.min(x, window.innerWidth - estimatedWidth - 8));
    const top = Math.max(4, Math.min(y, window.innerHeight - 8 - this.items.length * 34));
    this.element.style.left = `${String(Math.min(left, maxWidth))}px`;
    this.element.style.top = `${String(top)}px`;
    this.element.hidden = false;
    this.open = true;
    this.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const firstEnabled = this.items.find((item) => item.disabled !== true);
    const firstButton = firstEnabled === undefined ? null : this.element.querySelector<HTMLButtonElement>('.nova-menu-item:not([disabled])');
    if (firstButton !== null) firstButton.focus();
    // Clicking anywhere outside closes the menu.
    this.onOutside = (event) => {
      if (!(event.target instanceof Node) || !this.element.contains(event.target)) {
        this.close();
      }
    };
    document.addEventListener('pointerdown', this.onOutside, true);
    window.addEventListener('resize', () => this.close(), { once: true });
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.element.hidden = true;
    this.element.replaceChildren();
    if (this.onOutside !== undefined) {
      document.removeEventListener('pointerdown', this.onOutside, true);
      this.onOutside = undefined;
    }
    const restore = this.opener;
    this.opener = null;
    if (restore !== null && restore.isConnected) restore.focus();
  }

  private moveSelection(step: number): void {
    const buttons = [...this.element.querySelectorAll<HTMLButtonElement>('button:not([disabled])')];
    if (buttons.length === 0) return;
    const current = document.activeElement;
    const index = buttons.indexOf(current instanceof HTMLButtonElement ? current : buttons[0] as HTMLButtonElement);
    const next = buttons[(index + step + buttons.length) % buttons.length] as HTMLButtonElement | undefined;
    if (next !== undefined) next.focus();
  }
}
