// The calendar flyout: clicking the tray clock (the time stacked over the
// date) opens a month calendar right above the tray, the way Windows 11
// does. Pure DOM: weekday headers over a Monday-first day grid, today
// highlighted, and prev/next buttons to walk the months. Closes on an
// outside pointerdown or Escape — the panel's own keydown handler covers
// focus inside it, and the desktop's catch-all Escape listener covers the
// rest of the page.

export interface CalendarFlyoutOptions {
  /** The desktop surface (wallpaper layer) the panel is appended to. */
  overlayHost: HTMLElement;
  /** The tray clock button; pointer events on it must not count as
      "outside" (clicking it again toggles the flyout closed). */
  clockButton?: HTMLButtonElement | undefined;
}

export class CalendarFlyout {
  private readonly options: CalendarFlyoutOptions;
  private panel: HTMLElement | undefined;
  private gridHost: HTMLElement | undefined;
  private title: HTMLElement | undefined;
  /** First of the month currently displayed (local midnight). */
  private cursor: Date | undefined;
  private outsideListener: ((event: PointerEvent) => void) | undefined;

  constructor(options: CalendarFlyoutOptions) {
    this.options = options;
  }

  /** Build the panel and append it to the overlay host (hidden until opened). */
  mount(): void {
    const panel = document.createElement('section');
    panel.className = 'nova-calendar';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Calendar');
    panel.hidden = true;

    const header = document.createElement('div');
    header.className = 'nova-calendar-header';
    const prev = document.createElement('button');
    prev.type = 'button';
    prev.className = 'nova-calendar-nav';
    prev.setAttribute('aria-label', 'Previous month');
    prev.textContent = '‹';
    const heading = document.createElement('h3');
    const next = document.createElement('button');
    next.type = 'button';
    next.className = 'nova-calendar-nav';
    next.setAttribute('aria-label', 'Next month');
    next.textContent = '›';
    const shift = (months: number): void => {
      const cursor = this.cursor;
      if (cursor === undefined) return;
      // Day 1 of the target month; Date normalizes month overflow/underflow
      // (month -1 rolls to December of the previous year, and so on).
      this.cursor = new Date(cursor.getFullYear(), cursor.getMonth() + months, 1);
      this.render();
    };
    prev.addEventListener('click', () => shift(-1));
    next.addEventListener('click', () => shift(1));
    header.append(prev, heading, next);

    const weekdays = document.createElement('div');
    weekdays.className = 'nova-calendar-weekdays';
    // Monday-first weekday headers, derived from a known Monday (5 Jan 1970)
    // so the labels follow the user's locale.
    for (let i = 0; i < 7; i++) {
      const label = document.createElement('div');
      label.className = 'nova-calendar-weekday';
      label.textContent = new Date(1970, 0, 5 + i * 7).toLocaleDateString(undefined, { weekday: 'short' });
      weekdays.append(label);
    }

    const grid = document.createElement('div');
    grid.className = 'nova-calendar-grid';

    panel.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        this.close();
      }
    });

    panel.append(header, weekdays, grid);
    this.options.overlayHost.append(panel);
    this.panel = panel;
    this.title = heading;
    this.gridHost = grid;
    // Show the current month; render once so the panel is never empty.
    const now = new Date();
    this.cursor = new Date(now.getFullYear(), now.getMonth(), 1);
    this.render();
  }

  /** Open or close, depending on the current state. */
  toggle(): void {
    if (this.isOpen()) {
      this.close();
    } else {
      this.open();
    }
  }

  isOpen(): boolean {
    return this.panel !== undefined && !this.panel.hidden;
  }

  private open(): void {
    const panel = this.panel;
    if (panel === undefined || panel.hidden === false) return;
    // The clock keeps ticking while the flyout is closed; re-anchor to the
    // current month on every open (midnight may have rolled over).
    const now = new Date();
    this.cursor = new Date(now.getFullYear(), now.getMonth(), 1);
    this.render();
    panel.hidden = false;
    this.outsideListener = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panel.contains(target)) return;
      const clockButton = this.options.clockButton;
      if (clockButton !== undefined && clockButton.contains(target)) return;
      this.close();
    };
    document.addEventListener('pointerdown', this.outsideListener, true);
  }

  /** Close the flyout (public: the desktop's Escape chain calls this). */
  close(): void {
    const panel = this.panel;
    if (panel === undefined || panel.hidden) return;
    panel.hidden = true;
    if (this.outsideListener !== undefined) {
      document.removeEventListener('pointerdown', this.outsideListener, true);
      this.outsideListener = undefined;
    }
  }

  /** Rebuild the month grid and title for the current cursor month. */
  private render(): void {
    const grid = this.gridHost;
    const title = this.title;
    const cursor = this.cursor;
    if (grid === undefined || title === undefined || cursor === undefined) return;
    const year = cursor.getFullYear();
    const month = cursor.getMonth();
    title.textContent = cursor.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    const leading = (new Date(year, month, 1).getDay() + 6) % 7; // Monday-first offset
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const today = new Date();
    const isCurrentMonth = year === today.getFullYear() && month === today.getMonth();
    const cells: (number | null)[] = [];
    for (let i = 0; i < leading; i++) cells.push(null);
    for (let day = 1; day <= daysInMonth; day++) cells.push(day);
    while (cells.length % 7 !== 0) cells.push(null);
    const fragment = document.createDocumentFragment();
    for (const day of cells) {
      const cell = document.createElement('div');
      cell.className = 'nova-calendar-day';
      if (day === null) {
        cell.setAttribute('aria-hidden', 'true');
      } else {
        cell.textContent = String(day);
        if (isCurrentMonth && day === today.getDate()) cell.classList.add('today');
      }
      fragment.append(cell);
    }
    grid.replaceChildren(fragment);
  }

  destroy(): void {
    if (this.outsideListener !== undefined) {
      document.removeEventListener('pointerdown', this.outsideListener, true);
      this.outsideListener = undefined;
    }
    this.panel?.remove();
    this.panel = undefined;
    this.gridHost = undefined;
    this.title = undefined;
    this.cursor = undefined;
  }
}