// The window. One `<section>` per process: a title bar (icon, name, and
// minimize/maximize/close buttons), a body the app's UI fills, and eight
// resize handles. Dragging uses pointer events with `setPointerCapture`, so
// the gesture keeps receiving events even when the pointer leaves the bar.
// Dragging within 28 px of a screen edge snaps to that half of the desktop,
// with a translucent preview while the gesture is live (the preview itself
// is disabled under `prefers-reduced-motion`; the snap still applies).

import type { AppManifest } from '../kernel/syscalls';

export interface WindowRect {
  x: number;
  y: number;
  /** Width and height in CSS pixels. */
  w: number;
  h: number;
}

export interface WindowBounds {
  /** The desktop area the window lives in, in viewport coordinates. */
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface WindowHooks {
  /** The user clicked into this window (or Alt-Tabbed to it). */
  onFocus(): void;
  /** The user pressed close; the desktop kills the process and drops the window. */
  onClose(): void;
  /** Geometry or state changed; the desktop persists the layout (debounced). */
  onStateChanged(): void;
  /** Snap preview: null hides it, a rect shows where the window will land. */
  onSnapPreview(rect: WindowRect | null): void;
}

const MIN_W = 260;
const MIN_H = 180;
const SNAP_THRESHOLD = 28;

export class AppWindow {
  readonly pid: number;
  readonly manifest: AppManifest;
  readonly element: HTMLElement;
  /** The body element; app UI glue mounts into this. */
  readonly body: HTMLElement;

  private readonly hooks: WindowHooks;
  private readonly boundsProvider: () => WindowBounds;
  private rect: WindowRect;
  private minimized = false;
  private maximized = false;
  /** The rect the window had before it was maximized. */
  private restoreRect: WindowRect | undefined;
  private activeSnap: WindowRect | undefined;

  constructor(
    pid: number,
    manifest: AppManifest,
    rect: WindowRect,
    hooks: WindowHooks,
    boundsProvider: () => WindowBounds,
  ) {
    this.pid = pid;
    this.manifest = manifest;
    this.hooks = hooks;
    this.boundsProvider = boundsProvider;
    this.rect = { ...rect };

    const element = document.createElement('section');
    element.className = 'nova-window';
    element.setAttribute('aria-roledescription', 'window');
    element.setAttribute('aria-label', `${manifest.name} window`);
    element.tabIndex = -1;

    const bar = document.createElement('header');
    bar.className = 'nova-window-bar';
    const icon = document.createElement('span');
    icon.className = 'nova-window-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = manifest.icon;
    const title = document.createElement('span');
    title.className = 'nova-window-title';
    title.textContent = manifest.name;
    const controls = document.createElement('div');
    controls.className = 'nova-window-controls';
    const minimize = this.controlButton('Minimize', '−');
    const maximize = this.controlButton('Maximize', '□');
    const close = this.controlButton('Close', '×');
    minimize.addEventListener('click', () => this.toggleMinimize());
    maximize.addEventListener('click', () => this.toggleMaximize());
    close.addEventListener('click', () => {
      this.hooks.onClose();
    });
    controls.append(minimize, maximize, close);
    bar.append(icon, title, controls);

    const body = document.createElement('div');
    body.className = 'nova-window-body';
    element.append(bar, body);

    // Eight resize handles; CSS positions them on the edges and corners.
    for (const handle of ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw']) {
      const grip = document.createElement('div');
      grip.className = 'nova-window-grip';
      grip.dataset.handle = handle;
      grip.setAttribute('aria-hidden', 'true');
      grip.addEventListener('pointerdown', (event) => this.beginResize(event, handle));
      element.append(grip);
    }

    // Drag: pointerdown anywhere on the bar (but not on its buttons).
    bar.addEventListener('pointerdown', (event) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target !== null && target.closest('button') !== null) return;
      this.beginDrag(event);
    });
    // Clicking anywhere in the window focuses it.
    element.addEventListener('pointerdown', () => {
      this.hooks.onFocus();
      this.element.focus({ preventScroll: true });
    });
    element.addEventListener('focus', () => {
      this.hooks.onFocus();
    });

    this.element = element;
    this.body = body;
    this.applyRect();
  }

  private controlButton(label: string, glyph: string): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'nova-window-btn';
    button.setAttribute('aria-label', label);
    button.textContent = glyph;
    return button;
  }

  /** Current geometry (never the pre-maximize one while maximized). */
  getRect(): WindowRect {
    return { ...this.rect };
  }

  /** The geometry the window had before it was maximized, if ever. */
  preMaximizeRect(): WindowRect | undefined {
    return this.restoreRect === undefined ? undefined : { ...this.restoreRect };
  }

  isMinimized(): boolean {
    return this.minimized;
  }

  isMaximized(): boolean {
    return this.maximized;
  }

  /** Show the window again after minimize; no-op when already visible. */
  restore(): void {
    if (!this.minimized) return;
    this.minimized = false;
    this.element.hidden = false;
    this.hooks.onStateChanged();
  }

  toggleMinimize(): void {
    if (this.minimized) {
      this.restore();
    } else {
      this.minimized = true;
      this.element.hidden = true;
      this.hooks.onStateChanged();
    }
  }

  /** Hide the window; idempotent (the `ui.window` syscall uses this). */
  minimize(): void {
    if (this.minimized) return;
    this.toggleMinimize();
  }

  toggleMaximize(): void {
    const bounds = this.boundsProvider();
    if (this.maximized) {
      const previous = this.restoreRect ?? { x: 24, y: 24, w: 640, h: 420 };
      this.maximized = false;
      this.restoreRect = undefined;
      this.setRect(previous);
    } else {
      this.restoreRect = { ...this.rect };
      this.maximized = true;
      this.setRect({ x: bounds.left, y: bounds.top, w: bounds.width, h: bounds.height });
    }
    this.element.dataset.maximized = this.maximized ? 'true' : 'false';
    this.hooks.onStateChanged();
  }

  /** Fill the desktop area; idempotent (the `ui.window` syscall uses this). */
  maximize(): void {
    if (this.maximized) return;
    this.toggleMaximize();
  }

  /**
   * "Restore": undo minimize *and* maximize. The syscall's `restore` action
   * means "back to normal", not just "unhide".
   */
  restoreFully(): void {
    if (this.minimized) this.restore();
    if (this.maximized) this.toggleMaximize();
    this.hooks.onStateChanged();
  }

  /** Snap to the left half of the desktop area (same rect as drag-snap). */
  snapLeft(): void {
    const bounds = this.boundsProvider();
    this.setRect({ x: bounds.left, y: bounds.top, w: Math.floor(bounds.width / 2), h: bounds.height });
  }

  /** Snap to the right half of the desktop area (same rect as drag-snap). */
  snapRight(): void {
    const bounds = this.boundsProvider();
    this.setRect({
      x: bounds.left + Math.ceil(bounds.width / 2),
      y: bounds.top,
      w: Math.floor(bounds.width / 2),
      h: bounds.height,
    });
  }

  /** Move/resize the window, clamped into the desktop area. */
  setRect(rect: WindowRect): void {
    const bounds = this.boundsProvider();
    const w = Math.min(Math.max(rect.w, Math.min(MIN_W, bounds.width)), bounds.width);
    const h = Math.min(Math.max(rect.h, Math.min(MIN_H, bounds.height)), bounds.height);
    const x = Math.min(Math.max(rect.x, bounds.left), bounds.left + bounds.width - w);
    const y = Math.min(Math.max(rect.y, bounds.top), bounds.top + bounds.height - h);
    this.rect = { x, y, w, h };
    this.applyRect();
    this.hooks.onStateChanged();
  }

  private applyRect(): void {
    this.element.style.left = `${String(this.rect.x)}px`;
    this.element.style.top = `${String(this.rect.y)}px`;
    this.element.style.width = `${String(this.rect.w)}px`;
    this.element.style.height = `${String(this.rect.h)}px`;
  }

  // ------------------------------------------------------------------ drag

  private beginDrag(event: PointerEvent): void {
    if (event.button !== 0 || this.maximized) return;
    const bar = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    if (bar === null) return;
    const bounds = this.boundsProvider();
    const startX = event.clientX;
    const startY = event.clientY;
    const origin: WindowRect = { ...this.rect };
    this.activeSnap = undefined;
    bar.setPointerCapture(event.pointerId);

    const onMove = (moveEvent: PointerEvent): void => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      const candidate: WindowRect = {
        x: origin.x + dx,
        y: origin.y + dy,
        w: origin.w,
        h: origin.h,
      };
      // Snap hint: within SNAP_THRESHOLD of the left/right edge of the area.
      const leftEdge = candidate.x;
      const rightEdge = candidate.x + candidate.w;
      if (leftEdge <= bounds.left + SNAP_THRESHOLD) {
        this.activeSnap = { x: bounds.left, y: bounds.top, w: Math.floor(bounds.width / 2), h: bounds.height };
      } else if (rightEdge >= bounds.left + bounds.width - SNAP_THRESHOLD) {
        this.activeSnap = {
          x: bounds.left + Math.ceil(bounds.width / 2),
          y: bounds.top,
          w: Math.floor(bounds.width / 2),
          h: bounds.height,
        };
      } else {
        this.activeSnap = undefined;
      }
      this.hooks.onSnapPreview(this.activeSnap ?? null);
      this.setRect(candidate);
    };
    const onUp = (upEvent: PointerEvent): void => {
      bar.removeEventListener('pointermove', onMove);
      bar.removeEventListener('pointerup', onUp);
      bar.removeEventListener('pointercancel', onUp);
      this.hooks.onSnapPreview(null);
      const snap = this.activeSnap;
      this.activeSnap = undefined;
      if (snap !== undefined) this.setRect(snap);
      void upEvent;
    };
    bar.addEventListener('pointermove', onMove);
    bar.addEventListener('pointerup', onUp);
    bar.addEventListener('pointercancel', onUp);
  }

  // --------------------------------------------------------------- resize

  private beginResize(event: PointerEvent, handle: string): void {
    if (event.button !== 0 || this.maximized) return;
    const grip = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    if (grip === null) return;
    const bounds = this.boundsProvider();
    const startX = event.clientX;
    const startY = event.clientY;
    const origin: WindowRect = { ...this.rect };
    grip.setPointerCapture(event.pointerId);

    const onMove = (moveEvent: PointerEvent): void => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      let { x, y, w, h } = origin;
      if (handle.includes('e')) w = origin.w + dx;
      if (handle.includes('s')) h = origin.h + dy;
      if (handle.includes('w')) {
        w = origin.w - dx;
        x = origin.x + dx;
      }
      if (handle.includes('n')) {
        h = origin.h - dy;
        y = origin.y + dy;
      }
      // Clamp against the minimum size and the area, keeping the anchored
      // edge pinned while the other edge gives way.
      const maxWidth = handle.includes('w') ? origin.x + origin.w - bounds.left : bounds.left + bounds.width - x;
      const maxHeight = handle.includes('n') ? origin.y + origin.h - bounds.top : bounds.top + bounds.height - y;
      const minW = Math.min(MIN_W, bounds.width);
      const minH = Math.min(MIN_H, bounds.height);
      w = Math.min(Math.max(w, minW), Math.max(maxWidth, minW));
      h = Math.min(Math.max(h, minH), Math.max(maxHeight, minH));
      if (handle.includes('w')) x = Math.max(origin.x + origin.w - w, bounds.left);
      if (handle.includes('n')) y = Math.max(origin.y + origin.h - h, bounds.top);
      this.setRect({ x, y, w, h });
    };
    const onUp = (): void => {
      grip.removeEventListener('pointermove', onMove);
      grip.removeEventListener('pointerup', onUp);
      grip.removeEventListener('pointercancel', onUp);
    };
    grip.addEventListener('pointermove', onMove);
    grip.addEventListener('pointerup', onUp);
    grip.addEventListener('pointercancel', onUp);
  }

  /** Remove the element from the DOM (the desktop calls this on close/exit). */
  detach(): void {
    this.element.remove();
  }
}
