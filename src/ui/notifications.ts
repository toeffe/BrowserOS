// The notification center. `notify:posted` bus events arrive as toasts in an
// `aria-live="polite"` region (screen readers announce them; sighted users
// get a stacking card with a dismiss button and a 6.5 s auto-dismiss). Every
// notification also lands in the history panel behind the taskbar bell, which
// shows an unread badge; opening the panel clears the badge. Hovering a toast
// does not pause its timer — dismissal is explicit or automatic, never stuck.

import type { NotifyNotification } from '../kernel/syscalls';

const TOAST_LIFETIME_MS = 6_500;
const MAX_VISIBLE_TOASTS = 4;

export interface NotificationCenterOptions {
  /** The taskbar's right slot; the bell button is inserted here. */
  bellHost: HTMLElement;
  /** Where toasts and the history panel live (the desktop surface). */
  overlayHost: HTMLElement;
  /** Optional: notified whenever the unread badge count changes. */
  onBadgeChange?: (count: number) => void;
}

export class NotificationCenter {
  private readonly options: NotificationCenterOptions;
  private bell: HTMLButtonElement | undefined;
  private badge: HTMLElement | undefined;
  private region: HTMLElement | undefined;
  private panel: HTMLElement | undefined;
  private list: HTMLElement | undefined;
  private emptyNote: HTMLElement | undefined;
  private unread = 0;
  private timers = new Map<HTMLElement, number>();
  private outsideListener: ((event: PointerEvent) => void) | undefined;

  constructor(options: NotificationCenterOptions) {
    this.options = options;
  }

  mount(): void {
    const bell = document.createElement('button');
    bell.type = 'button';
    bell.className = 'nova-bell';
    bell.setAttribute('aria-label', 'Notifications');
    const glyph = document.createElement('span');
    glyph.setAttribute('aria-hidden', 'true');
    glyph.textContent = '🔔';
    const badge = document.createElement('span');
    badge.className = 'nova-bell-badge';
    badge.hidden = true;
    badge.textContent = '0';
    bell.append(glyph, badge);
    bell.addEventListener('click', () => this.togglePanel());

    const region = document.createElement('div');
    region.className = 'nova-toast-region';
    region.setAttribute('aria-live', 'polite');
    region.setAttribute('aria-label', 'Notifications');
    region.setAttribute('role', 'log');

    const panel = document.createElement('section');
    panel.className = 'nova-notif-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Notification center');
    panel.hidden = true;
    const header = document.createElement('div');
    header.className = 'nova-notif-header';
    const heading = document.createElement('h3');
    heading.textContent = 'Notifications';
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'nova-notif-clear';
    clear.textContent = 'Clear all';
    clear.addEventListener('click', () => this.clearHistory());
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'nova-notif-close';
    closeBtn.setAttribute('aria-label', 'Close notification center');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => this.closePanel());
    header.append(heading, clear, closeBtn);
    const list = document.createElement('ul');
    list.className = 'nova-notif-list';
    const emptyNote = document.createElement('p');
    emptyNote.className = 'nova-notif-empty';
    emptyNote.textContent = 'No notifications yet.';
    panel.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        this.closePanel();
      }
    });
    panel.append(header, list, emptyNote);

    // The bell leads the tray slot; theme and clock follow behind it.
    this.options.bellHost.insertBefore(bell, this.options.bellHost.firstChild);
    this.options.overlayHost.append(region, panel);
    this.bell = bell;
    this.badge = badge;
    this.region = region;
    this.panel = panel;
    this.list = list;
    this.emptyNote = emptyNote;
  }

  /** Show a notification: toast + history entry + badge bump. */
  post(notification: NotifyNotification): void {
    const region = this.region;
    if (region === undefined) return;
    const toast = this.buildToast(notification);
    region.append(toast);
    // Keep at most MAX_VISIBLE_TOASTS cards; the oldest leaves first.
    while (region.children.length > MAX_VISIBLE_TOASTS) {
      const oldest = region.firstElementChild;
      if (oldest === null || !(oldest instanceof HTMLElement)) break;
      this.dismissToast(oldest);
    }
    const timer = setTimeout(() => this.dismissToast(toast), TOAST_LIFETIME_MS);
    this.timers.set(toast, timer);
    this.addToHistory(notification);
    this.unread += 1;
    this.updateBadge();
  }

  private buildToast(notification: NotifyNotification): HTMLElement {
    const toast = document.createElement('div');
    toast.className = 'nova-toast';
    toast.dataset.level = notification.level;
    const title = document.createElement('h4');
    title.textContent = notification.title;
    const message = document.createElement('p');
    message.textContent = notification.message;
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'nova-toast-dismiss';
    dismiss.setAttribute('aria-label', `Dismiss: ${notification.title}`);
    dismiss.textContent = '×';
    dismiss.addEventListener('click', () => this.dismissToast(toast));
    toast.append(title, message, dismiss);
    return toast;
  }

  private dismissToast(toast: HTMLElement): void {
    const timer = this.timers.get(toast);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(toast);
    }
    toast.remove();
  }

  private addToHistory(notification: NotifyNotification): void {
    const list = this.list;
    const emptyNote = this.emptyNote;
    if (list === undefined || emptyNote === undefined) return;
    const item = document.createElement('li');
    item.dataset.level = notification.level;
    const title = document.createElement('span');
    title.className = 'item-title';
    title.textContent = notification.title;
    const message = document.createElement('span');
    message.className = 'item-message';
    message.textContent = notification.message;
    const time = document.createElement('time');
    time.className = 'item-time';
    const now = new Date();
    time.textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    item.append(title, message, time);
    list.prepend(item);
    emptyNote.hidden = list.children.length > 0;
  }

  private clearHistory(): void {
    const list = this.list;
    const emptyNote = this.emptyNote;
    if (list === undefined || emptyNote === undefined) return;
    list.replaceChildren();
    emptyNote.hidden = false;
  }

  togglePanel(): void {
    if (this.isOpen()) {
      this.closePanel();
    } else {
      this.openPanel();
    }
  }

  isOpen(): boolean {
    return this.panel !== undefined && !this.panel.hidden;
  }

  private openPanel(): void {
    const panel = this.panel;
    if (panel === undefined || panel.hidden === false) return;
    panel.hidden = false;
    this.unread = 0;
    this.updateBadge();
    this.outsideListener = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panel.contains(target)) return;
      if (this.bell !== undefined && this.bell.contains(target)) return;
      this.closePanel();
    };
    document.addEventListener('pointerdown', this.outsideListener, true);
  }

  closePanel(): void {
    const panel = this.panel;
    if (panel === undefined || panel.hidden) return;
    panel.hidden = true;
    if (this.outsideListener !== undefined) {
      document.removeEventListener('pointerdown', this.outsideListener, true);
      this.outsideListener = undefined;
    }
  }

  private updateBadge(): void {
    const badge = this.badge;
    const bell = this.bell;
    if (badge === undefined || bell === undefined) return;
    badge.hidden = this.unread === 0;
    badge.textContent = String(this.unread);
    bell.setAttribute('aria-label', this.unread === 0 ? 'Notifications' : `Notifications (${String(this.unread)} unread)`);
    this.options.onBadgeChange?.(this.unread);
  }

  destroy(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    if (this.outsideListener !== undefined) {
      document.removeEventListener('pointerdown', this.outsideListener, true);
      this.outsideListener = undefined;
    }
  }
}
