// The desktop shell. This is the orchestrator that composes the window
// manager, taskbar, launcher, notification center, context menu, dialogs,
// appearance and layout persistence into one coherent surface. Everything
// here runs on the main thread; apps live in workers and only ever reach the
// shell through syscalls (ui.confirm / ui.open) or `app` messages routed by
// the kernel.
//
// Responsibilities:
// - Launch apps (launcher, desktop icons, ui.open, layout restore) and own
//   one AppWindow per process, with z-order and a focus stack.
// - Alt-Tab (Ctrl+` as the guaranteed fallback) cycles visible windows.
// - Keyboard Escape priority: context menu > launcher > notification panel
//   > calendar flyout.
// - Reflect process lifecycle (start/exit/hang/resume) on the taskbar and
//   in the window set; hang state drives close-button signal choice.
// - Restore the saved window layout on boot; persist it (debounced, plus a
//   pagehide flush) so the scene survives a reload.
// - Render `notify:posted` bus events as toasts via the notification center.

import type { EventBus } from '../kernel/bus';
import type { Kernel } from '../kernel/kernel';
import type { UiService } from '../services/ui';
import type { UiWindowAction, UiWindowInfo } from '../kernel/syscalls';
import type { AppManifest } from '../kernel/syscalls';
import type { WindowRect, WindowBounds, WindowHooks } from './window';
import type { MenuItem } from './menu';
import { getManifest, listManifests } from '../apps/registry';
import { AppWindow } from './window';
import { ContextMenu } from './menu';
import { DialogHost } from './dialog';
import { Taskbar } from './taskbar';
import { Launcher } from './launcher';
import { NotificationCenter } from './notifications';
import { CalendarFlyout } from './calendar';
import type { AppearanceManager } from './appearance';
import { WALLPAPERS } from './appearance';
import type { LayoutStore, LayoutEntry } from './layout';

/**
 * Main-thread UI glue for one app process. The worker sends `app` messages;
 * the kernel routes them here by pid. Glue renders into the window body and
 * answers user input by pushing back through the kernel.
 */
export interface AppGlue {
  handle(payload: unknown): void;
}

/** Everything a glue factory needs to build UI glue for a new process. */
export interface GlueContext {
  /** The spawned process's pid; glue pushes UI events back to it. */
  pid: number;
  /** The window the glue renders into and observes for input. */
  window: AppWindow;
  /** The kernel, for pushing UI events to the process. */
  kernel: Kernel;
  /** The installed manifest (lets the factory branch on app id). */
  manifest: AppManifest;
  /**
   * Launch another app (with optional args) from glue code. This is how e.g.
   * the Files app hands a path to the Text Editor: the kernel-side syscall
   * table stays unchanged, and the new window+glue appear synchronously.
   */
  launch: (appId: string, args?: Record<string, unknown>) => number;
  /**
   * The args this process was launched with (undefined for restores and for
   * plain launches). Lets glue seed itself — the Image Viewer opens the
   * `defaultPath` the assistant or Files passed (plan §4.2).
   */
  args?: Record<string, unknown>;
}

export interface DesktopOptions {
  /** The #root element; the desktop builds its whole surface inside it. */
  root: HTMLElement;
  bus: EventBus;
  kernel: Kernel;
  appearance: AppearanceManager;
  layout: LayoutStore;
  /** The ui service; the desktop binds confirm/open implementations. */
  ui: UiService;
  /**
   * Builds main-thread UI glue for an app at launch. Called once per launch
   * before any `app` message can arrive; returning undefined keeps the app
   * headless (it drives itself purely through syscalls).
   */
  glueFactory?: (context: GlueContext) => AppGlue | undefined;
  /**
   * The taskbar mic button (assistant, plan §4.5). onToggle fires on click
   * and on Ctrl+Space; main.ts brings the assistant up if needed and pushes
   * the mic toggle to its worker. Desktop.setMicListening() mirrors the
   * assistant's mic state back onto the button.
   */
  mic?: {
    onToggle: () => void;
  };
}

interface OpenWindow {
  pid: number;
  manifest: AppManifest;
  window: AppWindow;
  glue: AppGlue | undefined;
  /** Mirror of the kernel's hung state, for close-button signal choice. */
  hung: boolean;
}

/** Cascade offset so stacked windows never fully overlap. */
const CASCADE_STEP = 28;
const CASCADE_COLS = 6;
const DEFAULT_W = 560;
const DEFAULT_H = 400;
/** Floor for the usable desktop area, even with a huge taskbar. */
const MIN_AREA_HEIGHT = 240;

export class Desktop {
  private readonly root: HTMLElement;
  private readonly bus: EventBus;
  private readonly kernel: Kernel;
  private readonly appearance: AppearanceManager;
  private readonly layout: LayoutStore;
  private readonly ui: UiService;
  private readonly glueFactory: ((context: GlueContext) => AppGlue | undefined) | undefined;
  private readonly micHook: { onToggle: () => void } | undefined;
  private micButton: HTMLButtonElement | undefined;

  private readonly windows = new Map<number, OpenWindow>();
  /** Most-recently-focused pids first; the last entry is the focused window. */
  private readonly focusStack: number[] = [];
  /** Monotonic z-index counter: raising a window never re-appends it. */
  private zTop = 0;

  private wallpaper!: HTMLElement;
  private layer!: HTMLElement;
  private iconsHost!: HTMLElement;
  private snapPreview!: HTMLElement;
  private taskbarBar!: HTMLElement;
  private taskbar!: Taskbar;
  private launcher!: Launcher;
  private notifications!: NotificationCenter;
  private calendar!: CalendarFlyout;
  private menu!: ContextMenu;
  private dialog!: DialogHost;

  private unsubscribers: (() => void)[] = [];
  private unrouteApp: (() => void) | undefined;
  private keyListener: ((event: KeyboardEvent) => void) | undefined;
  private pagehideListener: (() => void) | undefined;

  constructor(options: DesktopOptions) {
    this.root = options.root;
    this.bus = options.bus;
    this.kernel = options.kernel;
    this.appearance = options.appearance;
    this.layout = options.layout;
    this.ui = options.ui;
    this.glueFactory = options.glueFactory;
    this.micHook = options.mic;
  }

  /** Build the surface, wire every listener, restore the layout, start. */
  async mount(): Promise<void> {
    const surface = document.createElement('div');
    surface.className = 'nova-desktop';
    this.root.replaceChildren(surface);

    this.wallpaper = document.createElement('div');
    this.wallpaper.className = 'nova-wallpaper';

    this.layer = document.createElement('div');
    this.layer.className = 'nova-window-layer';

    this.iconsHost = document.createElement('div');
    this.iconsHost.className = 'nova-desktop-icons';
    this.iconsHost.setAttribute('role', 'list');
    this.iconsHost.setAttribute('aria-label', 'Desktop apps');

    this.snapPreview = document.createElement('div');
    this.snapPreview.className = 'nova-snap-preview';
    this.snapPreview.hidden = true;

    this.wallpaper.append(this.iconsHost, this.layer, this.snapPreview);
    surface.append(this.wallpaper);

    // ---------------------------------------------------------------- chrome
    this.taskbar = new Taskbar({
      onLauncherToggle: () => this.launcher.toggle(),
      onAppClick: (pid) => this.focusFromTaskbar(pid),
      onCycleTheme: () => this.appearance.cycleTheme(),
      onCalendarToggle: () => this.calendar.toggle(),
    });
    // The bar is the last in-flow child of the fixed desktop column, so the
    // flex:1 wallpaper fills the screen above it and the bar pins to the
    // bottom edge (mounting it on #root instead stranded it at the top).
    this.taskbar.mount(surface);
    this.taskbarBar = surface.querySelector<HTMLElement>('footer.nova-taskbar') as HTMLElement;

    this.notifications = new NotificationCenter({
      bellHost: this.taskbar.getRightSlot() as HTMLElement,
      overlayHost: this.wallpaper,
    });
    this.notifications.mount();

    // The mic button sits between the bell and the theme button (tray reads
    // bell, mic, theme, clock). It is optional: no hook, no button.
    if (this.micHook !== undefined) {
      const rightSlot = this.taskbar.getRightSlot();
      const themeButton = this.root.querySelector<HTMLElement>('.nova-theme-button');
      if (rightSlot !== undefined) {
        const micButton = document.createElement('button');
        micButton.type = 'button';
        micButton.className = 'nova-mic-button';
        micButton.textContent = '🎙';
        micButton.setAttribute('aria-label', 'Assistant microphone');
        micButton.setAttribute('aria-pressed', 'false');
        micButton.addEventListener('click', () => this.micHook?.onToggle());
        rightSlot.insertBefore(micButton, themeButton ?? rightSlot.firstChild);
        this.micButton = micButton;
      }
    }

    // The tray clock button opens the calendar flyout above the tray; the
    // desktop owns the flyout and hands it the clock button so pointer
    // events on the button itself don't count as "outside" and close it.
    this.calendar = new CalendarFlyout({
      overlayHost: this.wallpaper,
      clockButton: this.taskbar.getClockButton(),
    });
    this.calendar.mount();

    const launcherButton = this.taskbar.getLauncherButton();
    this.launcher =
      launcherButton === undefined
        ? new Launcher({ apps: listManifests(), onLaunch: (id) => this.launch(id) })
        : new Launcher({
            apps: listManifests(),
            onLaunch: (id) => this.launch(id),
            launcherButton,
          });
    this.launcher.mount(this.wallpaper);

    this.menu = new ContextMenu({ root: this.wallpaper });
    this.dialog = new DialogHost();

    // Sync the theme button's label with the persisted mode.
    const themeButton = this.root.querySelector<HTMLButtonElement>('.nova-theme-button');
    if (themeButton !== null) {
      const label = `Theme: ${this.appearance.themeMode()}`;
      themeButton.setAttribute('aria-label', label);
      themeButton.setAttribute('title', label);
    }

    // ------------------------------------------------------------ services
    this.ui.attach({
      confirm: (spec) => this.dialog.confirm(spec),
      open: (appId, args) => this.launch(appId, args),
      apps: () => listManifests().map((manifest) => manifest.id),
      windows: () => this.windowInfos(),
      windowControl: (pid, action) => this.windowControl(pid, action),
      appearance: () => ({ theme: this.appearance.themeMode(), wallpaper: this.appearance.wallpaperId() }),
      setAppearance: (change) => {
        if (change.theme !== undefined) this.appearance.setTheme(change.theme);
        if (change.wallpaper !== undefined) this.appearance.setWallpaper(change.wallpaper);
      },
    });

    // --------------------------------------------------------- bus wiring
    this.unsubscribers.push(
      this.bus.subscribe('notify:posted', (notification) => this.notifications.post(notification)),
      this.bus.subscribe('process:started', () => this.updateTaskbar()),
      this.bus.subscribe('process:exited', (event) => {
        this.removeWindow(event.pid);
        this.updateTaskbar();
      }),
      this.bus.subscribe('process:hung', (event) => {
        const open = this.windows.get(event.pid);
        if (open !== undefined) open.hung = true;
        this.updateTaskbar();
      }),
      this.bus.subscribe('process:resumed', (event) => {
        const open = this.windows.get(event.pid);
        if (open !== undefined) open.hung = false;
        this.updateTaskbar();
      }),
    );

    // Route `app` messages from workers to the owning window's glue. The
    // kernel already isolates each listener; we only look up the window.
    this.unrouteApp = this.kernel.onAppMessage((pid, payload) => {
      const open = this.windows.get(pid);
      open?.glue?.handle(payload);
    });

    // ------------------------------------------------ appearance + layout
    const applyWallpaper = (): void => {
      const preset = WALLPAPERS.find((entry) => entry.id === this.appearance.wallpaperId());
      this.wallpaper.style.background = preset?.css ?? 'var(--bg)';
    };
    this.unsubscribers.push(this.appearance.subscribe(applyWallpaper));
    applyWallpaper();

    // -------------------------------------------------- desktop surface UX
    // Double-click on empty desktop opens the launcher. The window layer is
    // pointer-events: none (windows opt back in individually), so the empty
    // desktop surface is the wallpaper itself.
    this.wallpaper.addEventListener('dblclick', (event) => {
      if (event.target === this.wallpaper) this.launcher.toggle();
    });
    // Right-click on empty desktop: a context menu of working actions.
    this.wallpaper.addEventListener('contextmenu', (event) => {
      if (event.target !== this.wallpaper) return;
      event.preventDefault();
      this.menu.openAt(event.clientX, event.clientY, this.surfaceMenuItems());
    });
    // Desktop icons: one button per installed app.
    for (const manifest of listManifests()) {
      const icon = document.createElement('button');
      icon.type = 'button';
      icon.className = 'nova-desktop-icon';
      icon.setAttribute('role', 'listitem');
      const glyph = document.createElement('span');
      glyph.className = 'icon-glyph';
      glyph.setAttribute('aria-hidden', 'true');
      glyph.innerHTML = manifest.icon;
      const label = document.createElement('span');
      label.className = 'icon-label';
      label.textContent = manifest.name;
      icon.append(glyph, label);
      icon.addEventListener('click', () => this.launch(manifest.id));
      icon.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        this.menu.openAt(event.clientX, event.clientY, [
          { label: 'Open', action: () => this.launch(manifest.id) },
          {
            label: 'Details',
            action: () =>
              this.dialog.info(
                manifest.name,
                `${manifest.description}\n\nPermissions: ${
                  manifest.permissions.length === 0
                    ? 'none'
                    : manifest.permissions.join(', ')
                }`,
              ),
          },
        ] satisfies readonly MenuItem[]);
      });
      this.iconsHost.append(icon);
    }

    // ------------------------------------------------------- window events
    window.addEventListener('resize', () => {
      // Re-clamp every window into the (possibly smaller) desktop area.
      for (const open of this.windows.values()) {
        open.window.setRect(open.window.getRect());
      }
      this.snapPreview.hidden = true;
      this.scheduleLayout();
    });

    // Escape priority: menu > launcher > notification panel > calendar.
    // Dialogs and the menu own their own Escape handling when focus is
    // inside them; this is the catch-all for focus anywhere else.
    this.keyListener = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (this.menu.isOpen) {
          this.menu.close();
          return;
        }
        if (this.launcher.isOpen()) {
          this.launcher.close();
          return;
        }
        if (this.notifications.isOpen()) {
          this.notifications.closePanel();
          return;
        }
        if (this.calendar.isOpen()) {
          this.calendar.close();
          return;
        }
        return;
      }
      // Ctrl+Space toggles the assistant mic (plan §4.5). It is also the
      // IME-switch combo on some layouts; the taskbar button stays as the
      // fallback, and preventDefault keeps browsers from acting on it.
      if (event.ctrlKey && !event.altKey && !event.metaKey && event.code === 'Space') {
        event.preventDefault();
        this.micHook?.onToggle();
        return;
      }
      // Alt-Tab is swallowed by some OS/browser combos; Ctrl+` is the
      // guaranteed fallback. Both switch to the most recent other window.
      if ((event.altKey && event.key === 'Tab') || (event.ctrlKey && event.key === '`')) {
        event.preventDefault();
        this.cycleFocus();
      }
    };
    document.addEventListener('keydown', this.keyListener);

    // pagehide is the last chance to persist the scene.
    this.pagehideListener = () => {
      void this.layout.saveNow(this.layoutEntries());
    };
    window.addEventListener('pagehide', this.pagehideListener);

    // ------------------------------------------------------ boot: restore
    const saved = await this.layout.load();
    await this.restoreLayout(saved);

    this.kernel.start();
  }

  /** Register UI glue for a running process (phase 4+ apps). */
  registerGlue(pid: number, glue: AppGlue): void {
    const open = this.windows.get(pid);
    if (open === undefined) return;
    open.glue = glue;
  }

  /**
   * Mirror the assistant's mic state onto the taskbar mic button (plan
   * §4.5). No-op when no mic hook is installed or the button is missing.
   */
  setMicListening(listening: boolean): void {
    if (this.micButton === undefined) return;
    this.micButton.setAttribute('aria-pressed', String(listening));
    this.micButton.classList.toggle('active', listening);
  }

  /** The window for a pid, if one is open (glue and taskbar lookups). */
  getWindow(pid: number): AppWindow | undefined {
    return this.windows.get(pid)?.window;
  }

  /** Snapshot of the open windows (the `ui.windows` syscall reports this). */
  windowInfos(): UiWindowInfo[] {
    return [...this.windows.values()].map((open) => ({
      pid: open.pid,
      appId: open.manifest.id,
      title: open.manifest.name,
      minimized: open.window.isMinimized(),
      maximized: open.window.isMaximized(),
    }));
  }

  /**
   * Drive one window; false when no window belongs to the pid. Focus also
   * un-minimizes, like clicking the taskbar entry does.
   */
  windowControl(pid: number, action: UiWindowAction): boolean {
    const open = this.windows.get(pid);
    if (open === undefined) return false;
    switch (action) {
      case 'focus':
        if (open.window.isMinimized()) open.window.restore();
        this.touchFocus(pid);
        open.window.element.focus({ preventScroll: true });
        return true;
      case 'minimize':
        open.window.minimize();
        return true;
      case 'maximize':
        open.window.maximize();
        return true;
      case 'restore':
        open.window.restoreFully();
        return true;
      case 'close':
        this.closeProcess(pid);
        return true;
      case 'snapLeft':
        open.window.snapLeft();
        return true;
      case 'snapRight':
        open.window.snapRight();
        return true;
    }
  }

  /**
   * Launch an installed app and open its window. Returns the pid. `args` are
   * launch arguments (e.g. `{ path: '/home/user/notes.txt' }`) delivered to
   * the worker on its init message. Throws on unknown app ids or a failed
   * worker boot (the ui.open syscall surfaces the error to the calling
   * process).
   */
  launch(appId: string, args?: Record<string, unknown>): number {
    const manifest = getManifest(appId);
    if (manifest === undefined) throw new Error(`no app is installed with id "${appId}"`);
    // singleInstance apps: focus (and un-minimize) the existing window instead
    // of spawning a second process.
    if (manifest.singleInstance === true) {
      for (const open of this.windows.values()) {
        if (open.manifest.id !== appId) continue;
        if (open.window.isMinimized()) open.window.restore();
        this.touchFocus(open.pid);
        open.window.element.focus({ preventScroll: true });
        return open.pid;
      }
    }
    const offset = this.windows.size % CASCADE_COLS;
    // Spawn clear of the desktop icon column (which ends around x=112): a
    // window that covers the shortcuts makes them unclickable, the way a real
    // OS keeps new windows away from the icon grid.
    const rect: WindowRect = {
      x: 148 + offset * CASCADE_STEP,
      y: 56 + offset * CASCADE_STEP,
      w: manifest.defaultSize?.w ?? DEFAULT_W,
      h: manifest.defaultSize?.h ?? DEFAULT_H,
    };
    const pid = this.kernel.spawn(manifest, args);
    const win = new AppWindow(pid, manifest, rect, this.hooksFor(pid), () => this.bounds());
    // The glue is attached before the first task yields, so no `app` message
    // from the worker can outrun it (spawn's init delivery is asynchronous).
    const open: OpenWindow = {
      pid,
      manifest,
      window: win,
      glue: this.glueFactory?.({
        pid,
        window: win,
        kernel: this.kernel,
        manifest,
        launch: (id, launchArgs) => this.launch(id, launchArgs),
        ...(args !== undefined ? { args } : {}),
      }),
      hung: false,
    };
    this.layer.append(win.element);
    this.raise(win.element);
    this.windows.set(pid, open);
    this.focusStack.push(pid);
    this.updateTaskbar();
    this.scheduleLayout();
    // A launched app owns the keyboard, like a real OS would. The window is
    // already topmost (z-ladder), so the focus event's touchFocus only moves
    // the focus stack — no detach, no iframe reload.
    win.element.focus({ preventScroll: true });
    return pid;
  }

  private hooksFor(pid: number): WindowHooks {
    return {
      onFocus: () => this.touchFocus(pid),
      onClose: () => this.closeProcess(pid),
      onStateChanged: () => this.scheduleLayout(),
      onSnapPreview: (rect: WindowRect | null) => {
        if (rect === null) {
          this.snapPreview.hidden = true;
          return;
        }
        this.snapPreview.style.left = `${String(rect.x)}px`;
        this.snapPreview.style.top = `${String(rect.y)}px`;
        this.snapPreview.style.width = `${String(rect.w)}px`;
        this.snapPreview.style.height = `${String(rect.h)}px`;
        this.snapPreview.hidden = false;
      },
    };
  }

  private bounds(): WindowBounds {
    const barHeight = this.taskbarBar.getBoundingClientRect().height;
    return {
      left: 0,
      top: 0,
      width: window.innerWidth,
      height: Math.max(MIN_AREA_HEIGHT, window.innerHeight - barHeight),
    };
  }

  /** Bring a window to front and make it the focused one. */
  private touchFocus(pid: number): void {
    const open = this.windows.get(pid);
    if (open === undefined) return;
    const index = this.focusStack.indexOf(pid);
    if (index !== -1) this.focusStack.splice(index, 1);
    this.focusStack.push(pid);
    // Raise via z-index, not DOM order: re-appending the element would detach
    // it, reloading any iframe inside (losing its state) and dropping focus.
    // The layer has `isolation: isolate`, so this ladder never escapes above
    // the chrome bands.
    this.raise(open.window.element);
    this.updateTaskbar();
  }

  /** Give an element the next z-index in the ladder (highest = topmost). */
  private raise(element: HTMLElement): void {
    this.zTop += 1;
    element.style.zIndex = String(this.zTop);
  }

  private focusFromTaskbar(pid: number): void {
    const open = this.windows.get(pid);
    if (open === undefined) return;
    if (open.window.isMinimized()) open.window.restore();
    this.touchFocus(pid);
    open.window.element.focus({ preventScroll: true });
  }

  /** Switch to the most recently focused *other* window (Alt-Tab). */
  private cycleFocus(): void {
    const visible = this.focusStack.filter((pid) => this.windows.has(pid));
    if (visible.length < 2) return;
    const target = visible[visible.length - 2] as number;
    const open = this.windows.get(target);
    if (open === undefined) return;
    if (open.window.isMinimized()) open.window.restore();
    this.touchFocus(target);
    open.window.element.focus({ preventScroll: true });
  }

  /**
   * Close request from the window's close button. Hung apps get SIGKILL
   * (they cannot answer SIGTERM); everyone else gets the cooperative path.
   * The window itself disappears when the process:exited event lands.
   */
  private closeProcess(pid: number): void {
    const open = this.windows.get(pid);
    if (open === undefined) return;
    try {
      this.kernel.kill(pid, open.hung ? 'SIGKILL' : 'SIGTERM');
    } catch (error) {
      console.error(`failed to signal pid ${String(pid)}`, error);
    }
  }

  private removeWindow(pid: number): void {
    const open = this.windows.get(pid);
    if (open === undefined) return;
    open.window.detach();
    this.windows.delete(pid);
    const index = this.focusStack.indexOf(pid);
    if (index !== -1) this.focusStack.splice(index, 1);
    this.scheduleLayout();
  }

  // ------------------------------------------------------------- taskbar

  private updateTaskbar(): void {
    const entries = [...this.windows.values()].map((open) => ({
      pid: open.pid,
      appId: open.manifest.id,
      name: open.manifest.name,
      icon: open.manifest.icon,
      focused: this.focusStack[this.focusStack.length - 1] === open.pid,
      minimized: open.window.isMinimized(),
      hung: open.hung,
    }));
    entries.sort((a, b) => a.pid - b.pid);
    this.taskbar.setRunning(entries);
  }

  // --------------------------------------------------------------- layout

  private layoutEntries(): LayoutEntry[] {
    return [...this.windows.values()].map((open) => ({
      appId: open.manifest.id,
      rect:
        open.window.isMaximized() && open.window.preMaximizeRect() !== undefined
          ? (open.window.preMaximizeRect() as WindowRect)
          : open.window.getRect(),
      minimized: open.window.isMinimized(),
      maximized: open.window.isMaximized(),
    }));
  }

  private scheduleLayout(): void {
    this.layout.scheduleSave(this.layoutEntries());
  }

  /** Relaunch everything from a saved scene; bad entries never block boot. */
  private async restoreLayout(entries: readonly LayoutEntry[]): Promise<void> {
    for (const entry of entries) {
      if (getManifest(entry.appId) === undefined) continue;
      try {
        const pid = this.launch(entry.appId);
        const open = this.windows.get(pid);
        if (open === undefined) continue;
        open.window.setRect(entry.rect);
        if (entry.maximized) open.window.toggleMaximize();
        if (entry.minimized) open.window.toggleMinimize();
      } catch (error) {
        console.error(`failed to restore app "${entry.appId}"`, error);
      }
    }
  }

  // ---------------------------------------------------------- context menu

  private surfaceMenuItems(): MenuItem[] {
    const items: MenuItem[] = [
      { label: 'Open app launcher', action: () => this.launcher.toggle() },
      { label: 'Notification history', action: () => this.notifications.togglePanel() },
      { label: 'Cycle theme', action: () => this.appearance.cycleTheme() },
    ];
    for (const preset of WALLPAPERS) {
      items.push({
        label: `Wallpaper: ${preset.name}`,
        disabled: preset.id === this.appearance.wallpaperId(),
        action: () => this.appearance.setWallpaper(preset.id),
      });
    }
    return items;
  }

  /** Tear everything down (tests and hot-reload safety). */
  destroy(): void {
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers = [];
    this.unrouteApp?.();
    this.unrouteApp = undefined;
    if (this.keyListener !== undefined) {
      document.removeEventListener('keydown', this.keyListener);
      this.keyListener = undefined;
    }
    if (this.pagehideListener !== undefined) {
      window.removeEventListener('pagehide', this.pagehideListener);
      this.pagehideListener = undefined;
    }
    this.taskbar.destroy();
    this.notifications.destroy();
    this.calendar.destroy();
    this.menu.close();
    for (const open of this.windows.values()) open.window.detach();
    this.windows.clear();
    this.focusStack.length = 0;
    this.zTop = 0;
    this.root.replaceChildren();
  }
}