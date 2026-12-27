// Files UI glue (main thread), styled after Windows 11 File Explorer: a
// toolbar with back/forward/up and a clickable breadcrumb, a Quick access
// sidebar, Name / Date modified / Type / Size columns with sortable headers,
// and a status bar with the item count. Rows are real buttons, so the
// listing is keyboard accessible; clicking one pushes `activate` back to the
// worker. An `open` payload launches the Text Editor on the file's path
// through the glue's launch channel.

import type { Kernel } from '../../kernel/kernel';
import type { AppWindow } from '../../ui/window';
import type { DirEntry } from '../../kernel/syscalls';
import { pathSegments } from '../../fs/paths';
import { formatDate, formatSize, typeLabel } from './listing';
import type { SortDir, SortKey } from './protocol';
import type { FilesInput } from './protocol';

export interface FilesGlueOptions {
  /** The Files worker's pid; input is pushed back to it. */
  pid: number;
  /** The window to render into. */
  window: AppWindow;
  /** The kernel, used to push input to the worker. */
  kernel: Kernel;
  /** Launch another app with args (how a file opens in the editor). */
  launch: (appId: string, args?: Record<string, unknown>) => number;
}

/** Sidebar quick-access targets, mirroring Explorer's navigation pane. */
const QUICK_ACCESS: ReadonlyArray<{ label: string; path: string }> = [
  { label: 'Home', path: '/home/user' },
  { label: 'Pictures', path: '/home/user/pictures' },
  { label: 'Temp', path: '/tmp' },
  { label: 'System', path: '/etc' },
];

/** Column headers in Explorer's order, with the wire sort key each drives. */
const COLUMNS: ReadonlyArray<{ label: string; key: SortKey }> = [
  { label: 'Name', key: 'name' },
  { label: 'Date modified', key: 'mtime' },
  { label: 'Type', key: 'type' },
  { label: 'Size', key: 'size' },
];

/** Small hand-drawn icons (static markup, no user data) for folders/files. */
const FOLDER_ICON =
  '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' +
  '<path d="M1.6 4.2V3.3c0-.6.5-1.1 1.1-1.1h3.2l1.4 1.4h7.1c.6 0 1.1.5 1.1 1.1v7c0 .6-.5 1.1-1.1 1.1H2.7c-.6 0-1.1-.5-1.1-1.1z"/>' +
  '</svg>';
const FILE_ICON =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M4 1.8h5.5l3.5 3.5v8.7c0 .6-.5 1.1-1.1 1.1H4.6c-.6 0-1.1-.5-1.1-1.1V2.9c0-.6.5-1.1 1.1-1.1z"/>' +
  '<path d="M9.5 1.8v3.5h3.5"/>' +
  '</svg>';

function iconSpan(kind: 'folder' | 'file'): HTMLElement {
  const span = document.createElement('span');
  span.className = kind === 'folder' ? 'nova-files-icon-folder' : 'nova-files-icon-file';
  span.innerHTML = kind === 'folder' ? FOLDER_ICON : FILE_ICON;
  return span;
}

export class FilesGlue {
  private readonly pid: number;
  private readonly kernel: Kernel;
  private readonly launch: FilesGlueOptions['launch'];

  private readonly backButton: HTMLButtonElement;
  private readonly forwardButton: HTMLButtonElement;
  private readonly crumbs: HTMLElement;
  private readonly sideItems: Map<string, HTMLButtonElement>;
  private readonly headButtons: Map<SortKey, HTMLButtonElement>;
  private readonly errorBanner: HTMLElement;
  private readonly list: HTMLElement;
  private readonly statusCount: HTMLElement;

  constructor(options: FilesGlueOptions) {
    this.pid = options.pid;
    this.kernel = options.kernel;
    this.launch = options.launch;

    const root = document.createElement('div');
    root.className = 'nova-files';

    // ------------------------------------------------------------ toolbar
    const toolbar = document.createElement('div');
    toolbar.className = 'nova-files-toolbar';

    const nav = document.createElement('div');
    nav.className = 'nova-files-nav';
    this.backButton = this.navButton('Back', '←', { kind: 'back' });
    this.forwardButton = this.navButton('Forward', '→', { kind: 'forward' });
    const upButton = this.navButton('Up', '↑', { kind: 'up' });
    nav.append(this.backButton, this.forwardButton, upButton);

    this.crumbs = document.createElement('nav');
    this.crumbs.className = 'nova-files-crumbs';
    this.crumbs.setAttribute('aria-label', 'Breadcrumb');

    const actions = document.createElement('div');
    actions.className = 'nova-files-toolbar-actions';
    const newButton = document.createElement('button');
    newButton.type = 'button';
    newButton.className = 'nova-files-btn';
    newButton.textContent = 'New file';
    newButton.addEventListener('click', () => this.push({ kind: 'new-file' }));
    const refreshButton = document.createElement('button');
    refreshButton.type = 'button';
    refreshButton.className = 'nova-files-btn';
    refreshButton.textContent = 'Refresh';
    refreshButton.addEventListener('click', () => this.push({ kind: 'refresh' }));
    actions.append(newButton, refreshButton);

    toolbar.append(nav, this.crumbs, actions);

    // ------------------------------------------------------- sidebar + list
    const content = document.createElement('div');
    content.className = 'nova-files-content';

    const side = document.createElement('aside');
    side.className = 'nova-files-side';
    side.setAttribute('aria-label', 'Quick access');
    const heading = document.createElement('div');
    heading.className = 'nova-files-side-heading';
    heading.textContent = 'Quick access';
    side.append(heading);
    this.sideItems = new Map();
    for (const target of QUICK_ACCESS) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'nova-files-side-item';
      item.append(iconSpan('folder'));
      const label = document.createElement('span');
      label.textContent = target.label;
      item.append(label);
      item.addEventListener('click', () => this.push({ kind: 'goto', path: target.path }));
      this.sideItems.set(target.path, item);
      side.append(item);
    }

    const main = document.createElement('section');
    main.className = 'nova-files-main';
    main.setAttribute('aria-label', 'Files');

    this.errorBanner = document.createElement('div');
    this.errorBanner.className = 'nova-files-error';
    this.errorBanner.hidden = true;

    const head = document.createElement('div');
    head.className = 'nova-files-head';
    this.headButtons = new Map();
    for (const column of COLUMNS) {
      const header = document.createElement('button');
      header.type = 'button';
      header.className = 'nova-files-headbtn';
      const text = document.createElement('span');
      text.textContent = column.label;
      const arrow = document.createElement('span');
      arrow.className = 'nova-files-arrow';
      arrow.setAttribute('aria-hidden', 'true');
      header.append(text, arrow);
      header.addEventListener('click', () => this.push({ kind: 'sort', key: column.key }));
      this.headButtons.set(column.key, header);
      head.append(header);
    }

    this.list = document.createElement('div');
    this.list.className = 'nova-files-list';
    this.list.setAttribute('role', 'list');
    this.list.setAttribute('aria-label', 'Directory contents');

    main.append(this.errorBanner, head, this.list);

    // ----------------------------------------------------------- status bar
    const status = document.createElement('div');
    status.className = 'nova-files-status';
    this.statusCount = document.createElement('span');
    this.statusCount.className = 'nova-files-count';
    this.statusCount.textContent = '0 items';
    status.append(this.statusCount);

    root.append(toolbar, content, status);
    content.append(side, main);
    options.window.body.append(root);
  }

  /** AppGlue entry point: a render or an open directive from the worker. */
  handle(payload: unknown): void {
    if (typeof payload !== 'object' || payload === null) return;
    const message = payload as {
      kind?: unknown;
      path?: unknown;
      entries?: unknown;
      sortKey?: unknown;
      sortDir?: unknown;
      canBack?: unknown;
      canForward?: unknown;
      error?: unknown;
    };
    if (message.kind === 'render') {
      const path = typeof message.path === 'string' ? message.path : '/';
      const entries = Array.isArray(message.entries) ? (message.entries as DirEntry[]) : [];
      const error = typeof message.error === 'string' ? message.error : undefined;
      const key: SortKey =
        message.sortKey === 'name' || message.sortKey === 'mtime' || message.sortKey === 'type' || message.sortKey === 'size'
          ? message.sortKey
          : 'name';
      const dir: SortDir = message.sortDir === 'desc' ? 'desc' : 'asc';
      this.renderListing(path, entries, {
        canBack: message.canBack === true,
        canForward: message.canForward === true,
        sortKey: key,
        sortDir: dir,
        error,
      });
      return;
    }
    if (message.kind === 'open') {
      if (typeof message.path === 'string' && message.path !== '') {
        this.launch('editor', { path: message.path });
      }
    }
  }

  private navButton(label: string, glyph: string, input: FilesInput): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'nova-files-btn nova-files-navbtn';
    button.setAttribute('aria-label', label);
    button.setAttribute('title', label);
    button.textContent = glyph;
    button.addEventListener('click', () => this.push(input));
    return button;
  }

  private renderListing(
    path: string,
    entries: DirEntry[],
    state: {
      canBack: boolean;
      canForward: boolean;
      sortKey: SortKey;
      sortDir: SortDir;
      error?: string | undefined;
    },
  ): void {
    // Toolbar: navigation history state.
    this.backButton.disabled = !state.canBack;
    this.forwardButton.disabled = !state.canForward;

    // Breadcrumb: one clickable segment per path component, root labeled
    // "NovaOS" the way Explorer labels the computer.
    this.crumbs.replaceChildren();
    const segments = pathSegments(path);
    const rootCrumb = document.createElement('button');
    rootCrumb.type = 'button';
    rootCrumb.className = 'nova-files-crumb';
    rootCrumb.textContent = 'NovaOS';
    rootCrumb.addEventListener('click', () => this.push({ kind: 'goto', path: '/' }));
    this.crumbs.append(rootCrumb);
    let walked = '';
    for (const segment of segments) {
      const separator = document.createElement('span');
      separator.className = 'nova-files-crumb-sep';
      separator.setAttribute('aria-hidden', 'true');
      separator.textContent = '›';
      const crumb = document.createElement('button');
      crumb.type = 'button';
      crumb.className = 'nova-files-crumb';
      crumb.textContent = segment;
      walked += `/${segment}`;
      const target = walked;
      crumb.addEventListener('click', () => this.push({ kind: 'goto', path: target }));
      this.crumbs.append(separator, crumb);
    }

    // Sidebar: highlight the quick-access target we are currently in.
    for (const [target, item] of this.sideItems) {
      if (target === path) item.setAttribute('aria-current', 'true');
      else item.removeAttribute('aria-current');
    }

    // Column headers: arrow on the active sort, direction from the worker.
    for (const [key, header] of this.headButtons) {
      const arrow = header.querySelector('.nova-files-arrow');
      if (key === state.sortKey) {
        header.setAttribute('data-active', 'true');
        if (arrow !== null) arrow.textContent = state.sortDir === 'asc' ? '▲' : '▼';
      } else {
        header.removeAttribute('data-active');
        if (arrow !== null) arrow.textContent = '';
      }
    }

    // Error strip + rows.
    this.errorBanner.hidden = state.error === undefined;
    if (state.error !== undefined) this.errorBanner.textContent = state.error;
    this.list.replaceChildren();
    if (entries.length === 0 && state.error === undefined) {
      const empty = document.createElement('div');
      empty.className = 'nova-files-empty';
      empty.textContent = 'This directory is empty.';
      this.list.append(empty);
    }
    for (const entry of entries) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'nova-files-row';
      row.setAttribute('role', 'listitem');
      row.append(iconSpan(entry.type === 'dir' ? 'folder' : 'file'));
      const name = document.createElement('span');
      name.className = 'nova-files-cell-name';
      name.textContent = entry.name;
      const date = document.createElement('span');
      date.className = 'nova-files-cell-meta';
      date.textContent = formatDate(entry.mtime);
      const type = document.createElement('span');
      type.className = 'nova-files-cell-meta';
      type.textContent = typeLabel(entry);
      const size = document.createElement('span');
      size.className = 'nova-files-cell-meta';
      size.textContent = entry.type === 'dir' ? '' : formatSize(entry.size);
      row.append(name, date, type, size);
      row.addEventListener('click', () => this.push({ kind: 'activate', name: entry.name }));
      this.list.append(row);
    }

    // Status bar: item count, Explorer-style.
    const count = entries.length;
    this.statusCount.textContent = count === 1 ? '1 item' : `${String(count)} items`;
  }

  private push(input: FilesInput): void {
    this.kernel.push(this.pid, 'ui', input);
  }
}
