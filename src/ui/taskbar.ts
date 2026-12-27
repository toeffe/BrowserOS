// The taskbar, Windows 11 style: the start button and one icon pill per
// running app (focused/minimized/hung states are reflected) form a group
// centered in the bar, while the tray on the right holds the notification
// bell (inserted by the desktop), a theme-cycle button, and a live clock
// button that stacks the time over the date and opens the calendar flyout.
// Pure DOM; the desktop owns the state and feeds `setRunning` whenever
// processes or focus change.

export interface RunningAppEntry {
  pid: number;
  appId: string;
  name: string;
  icon: string;
  focused: boolean;
  minimized: boolean;
  hung: boolean;
}

export interface TaskbarOptions {
  /** The launcher button was pressed (toggle panel). */
  onLauncherToggle(): void;
  /** A running-app button was pressed: focus (or restore) that window. */
  onAppClick(pid: number): void;
  /** Cycle the theme; returns the new mode for the button's label. */
  onCycleTheme(): string;
  /** The tray clock button was pressed (toggle the calendar flyout). */
  onCalendarToggle(): void;
}

const CLOCK_INTERVAL_MS = 1_000;

function formatClock(now: Date): string {
  return now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export class Taskbar {
  private readonly options: TaskbarOptions;
  private element: HTMLElement | undefined;
  private appsHost: HTMLElement | undefined;
  private rightSlot: HTMLElement | undefined;
  private launcherButton: HTMLButtonElement | undefined;
  private themeButton: HTMLButtonElement | undefined;
  private clock: HTMLButtonElement | undefined;
  private clockTimer: number | undefined;

  constructor(options: TaskbarOptions) {
    this.options = options;
  }

  /** Build and append the taskbar to `parent` (the desktop surface). */
  mount(parent: HTMLElement): void {
    const bar = document.createElement('footer');
    bar.className = 'nova-taskbar';

    const launcher = document.createElement('button');
    launcher.type = 'button';
    launcher.className = 'nova-launcher-button';
    launcher.setAttribute('aria-label', 'Open the app launcher');
    // Icon-only start button, the way Windows 11 presents it; the aria-label
    // carries the meaning for assistive tech.
    launcher.textContent = '⊞';
    launcher.addEventListener('click', () => this.options.onLauncherToggle());

    const apps = document.createElement('div');
    apps.className = 'nova-taskbar-apps';
    apps.setAttribute('role', 'group');
    apps.setAttribute('aria-label', 'Running apps');

    // Windows 11 centers the start button and the running-app icons; two
    // equal spacers hold that group in the middle of the bar and leave the
    // tray pinned to the right edge.
    const center = document.createElement('div');
    center.className = 'nova-taskbar-center';
    center.append(launcher, apps);

    const spacerLeft = document.createElement('div');
    spacerLeft.className = 'nova-taskbar-spacer';

    const spacerRight = document.createElement('div');
    spacerRight.className = 'nova-taskbar-spacer';

    const right = document.createElement('div');
    right.className = 'nova-taskbar-right';

    const theme = document.createElement('button');
    theme.type = 'button';
    theme.className = 'nova-theme-button';
    theme.setAttribute('aria-label', 'Theme: system');
    theme.textContent = '◐';
    theme.addEventListener('click', () => {
      const mode = this.options.onCycleTheme();
      theme.setAttribute('aria-label', `Theme: ${mode}`);
      theme.setAttribute('title', `Theme: ${mode}`);
    });

    // The tray clock stacks the time over the date, the way Windows 11 does.
    // It is a button: clicking it toggles the calendar flyout (the desktop
    // wires that up), so the tick also refreshes its tooltip.
    const clock = document.createElement('button');
    clock.type = 'button';
    clock.className = 'nova-clock';
    clock.setAttribute('aria-label', 'Open the calendar');
    const timeLine = document.createElement('span');
    timeLine.className = 'nova-clock-time';
    const dateLine = document.createElement('span');
    dateLine.className = 'nova-clock-date';
    clock.append(timeLine, dateLine);
    const tick = (): void => {
      const now = new Date();
      timeLine.textContent = formatClock(now);
      dateLine.textContent = now.toLocaleDateString([], { month: '2-digit', day: '2-digit', year: 'numeric' });
      clock.setAttribute('title', `${String(timeLine.textContent)} ${String(dateLine.textContent)}`);
    };
    tick();
    clock.addEventListener('click', () => this.options.onCalendarToggle());
    this.clockTimer = setInterval(tick, CLOCK_INTERVAL_MS);

    // The tray holds theme + clock; the desktop inserts the bell into the
    // same slot (at its front), so the tray reads bell, theme, clock.
    right.append(theme, clock);
    bar.append(spacerLeft, center, spacerRight, right);
    parent.append(bar);
    this.element = bar;
    this.appsHost = apps;
    this.rightSlot = right;
    this.launcherButton = launcher;
    this.themeButton = theme;
    this.clock = clock;
  }

  /** The launcher button, so the desktop can exclude it from outside-clicks. */
  getLauncherButton(): HTMLButtonElement | undefined {
    return this.launcherButton;
  }

  /** Where the notification bell button gets inserted (before theme/clock). */
  getRightSlot(): HTMLElement | undefined {
    return this.rightSlot;
  }

  /** The tray clock button, so the calendar flyout can exclude it from
      outside-click closes. */
  getClockButton(): HTMLButtonElement | undefined {
    return this.clock;
  }

  /** Rebuild the running-app buttons from the current process state. */
  setRunning(entries: readonly RunningAppEntry[]): void {
    const host = this.appsHost;
    if (host === undefined) return;
    host.replaceChildren();
    for (const entry of entries) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'nova-taskbar-app';
      button.dataset.appId = entry.appId;
      const suffix = entry.hung ? ' (not responding)' : entry.minimized ? ' (minimized)' : '';
      button.setAttribute('aria-label', `${entry.name}${suffix}`);
      button.setAttribute('title', `${entry.name}${suffix}`);
      if (entry.focused) button.classList.add('active');
      if (entry.minimized) button.classList.add('minimized');
      if (entry.hung) button.classList.add('hung');
      const icon = document.createElement('span');
      icon.className = 'app-icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = entry.icon;
      const name = document.createElement('span');
      name.className = 'app-name';
      name.textContent = entry.name;
      button.append(icon, name);
      button.addEventListener('click', () => this.options.onAppClick(entry.pid));
      host.append(button);
    }
  }

  destroy(): void {
    if (this.clockTimer !== undefined) {
      clearInterval(this.clockTimer);
      this.clockTimer = undefined;
    }
    this.element?.remove();
    this.element = undefined;
    this.appsHost = undefined;
    this.rightSlot = undefined;
    this.launcherButton = undefined;
    this.themeButton = undefined;
    this.clock = undefined;
  }
}
