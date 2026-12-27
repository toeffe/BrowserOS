// Files UI glue (main thread). Renders the directory listing the worker
// sends: a toolbar (path, Up, New file), then one row per entry. Rows are
// real buttons, so the listing is keyboard accessible; clicking one pushes
// `activate` back to the worker. An `open` payload launches the Text Editor
// on the file's path through the glue's launch channel.

import type { Kernel } from '../../kernel/kernel';
import type { AppWindow } from '../../ui/window';
import type { DirEntry } from '../../kernel/syscalls';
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

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatMtime(mtime: number): string {
  const date = new Date(mtime);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export class FilesGlue {
  private readonly pid: number;
  private readonly kernel: Kernel;
  private readonly launch: FilesGlueOptions['launch'];
  private readonly pathLabel: HTMLElement;
  private readonly list: HTMLElement;
  private readonly errorBanner: HTMLElement;

  constructor(options: FilesGlueOptions) {
    this.pid = options.pid;
    this.kernel = options.kernel;
    this.launch = options.launch;

    const root = document.createElement('div');
    root.className = 'nova-files';

    const toolbar = document.createElement('div');
    toolbar.className = 'nova-files-toolbar';
    this.pathLabel = document.createElement('span');
    this.pathLabel.className = 'nova-files-path';
    this.pathLabel.textContent = '/';
    const upButton = document.createElement('button');
    upButton.type = 'button';
    upButton.className = 'nova-files-btn';
    upButton.textContent = 'Up';
    upButton.addEventListener('click', () => this.push({ kind: 'up' }));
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
    toolbar.append(this.pathLabel, upButton, newButton, refreshButton);

    this.errorBanner = document.createElement('div');
    this.errorBanner.className = 'nova-files-error';
    this.errorBanner.hidden = true;

    this.list = document.createElement('div');
    this.list.className = 'nova-files-list';
    this.list.setAttribute('role', 'list');

    root.append(toolbar, this.errorBanner, this.list);
    options.window.body.append(root);
  }

  /** AppGlue entry point: a render or an open directive from the worker. */
  handle(payload: unknown): void {
    if (typeof payload !== 'object' || payload === null) return;
    const message = payload as { kind?: unknown; path?: unknown; entries?: unknown; error?: unknown };
    if (message.kind === 'render') {
      const path = typeof message.path === 'string' ? message.path : '/';
      const entries = Array.isArray(message.entries) ? (message.entries as DirEntry[]) : [];
      const error = typeof message.error === 'string' ? message.error : undefined;
      this.renderListing(path, entries, error);
      return;
    }
    if (message.kind === 'open') {
      if (typeof message.path === 'string' && message.path !== '') {
        this.launch('editor', { path: message.path });
      }
    }
  }

  private renderListing(path: string, entries: DirEntry[], error?: string): void {
    this.pathLabel.textContent = path;
    this.errorBanner.hidden = error === undefined;
    if (error !== undefined) this.errorBanner.textContent = error;
    this.list.replaceChildren();
    if (entries.length === 0 && error === undefined) {
      const empty = document.createElement('div');
      empty.className = 'nova-files-empty';
      empty.textContent = 'This directory is empty.';
      this.list.append(empty);
      return;
    }
    for (const entry of entries) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'nova-files-row';
      row.setAttribute('role', 'listitem');
      const glyph = document.createElement('span');
      glyph.className = 'nova-files-glyph';
      glyph.setAttribute('aria-hidden', 'true');
      glyph.textContent = entry.type === 'dir' ? '▸' : '·';
      const name = document.createElement('span');
      name.className = 'nova-files-name';
      name.textContent = entry.name;
      const meta = document.createElement('span');
      meta.className = 'nova-files-meta';
      meta.textContent =
        entry.type === 'dir' ? formatMtime(entry.mtime) : `${formatSize(entry.size)} · ${formatMtime(entry.mtime)}`;
      row.append(glyph, name, meta);
      row.addEventListener('click', () => this.push({ kind: 'activate', name: entry.name }));
      this.list.append(row);
    }
  }

  private push(input: FilesInput): void {
    this.kernel.push(this.pid, 'ui', input);
  }
}
