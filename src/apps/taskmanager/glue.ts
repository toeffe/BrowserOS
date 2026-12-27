// Task Manager UI glue (main thread). Renders one row per process with its
// pid, name, state and uptime, plus two termination buttons: "End" sends
// SIGTERM (cooperative — the kernel escalates to SIGKILL if the app never
// answers), "Force End" sends SIGKILL immediately. A Refresh button re-reads
// the table through the worker.

import type { Kernel } from '../../kernel/kernel';
import type { AppWindow } from '../../ui/window';
import type { ProcessInfo } from '../../kernel/syscalls';
import type { TaskInput } from './protocol';

export interface TaskManagerGlueOptions {
  /** The worker's pid; input is pushed back to it. */
  pid: number;
  /** The window to render into. */
  window: AppWindow;
  /** The kernel, used to push refresh/kill requests. */
  kernel: Kernel;
}

function formatUptime(startedAt: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  if (seconds < 60) return `${String(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return `${String(minutes)}m ${String(rest)}s`;
  const hours = Math.floor(minutes / 60);
  return `${String(hours)}h ${String(minutes % 60)}m`;
}

export class TaskManagerGlue {
  private readonly pid: number;
  private readonly kernel: Kernel;
  private readonly list: HTMLElement;
  private readonly errorBanner: HTMLElement;

  constructor(options: TaskManagerGlueOptions) {
    this.pid = options.pid;
    this.kernel = options.kernel;

    const root = document.createElement('div');
    root.className = 'nova-tm';

    const toolbar = document.createElement('div');
    toolbar.className = 'nova-tm-toolbar';
    const refreshButton = document.createElement('button');
    refreshButton.type = 'button';
    refreshButton.className = 'nova-tm-btn';
    refreshButton.textContent = 'Refresh';
    refreshButton.addEventListener('click', () => this.push({ kind: 'refresh' }));
    toolbar.append(refreshButton);

    this.errorBanner = document.createElement('div');
    this.errorBanner.className = 'nova-tm-error';
    this.errorBanner.hidden = true;

    this.list = document.createElement('div');
    this.list.className = 'nova-tm-list';
    this.list.setAttribute('role', 'list');
    this.list.textContent = 'Reading the process table…';

    root.append(toolbar, this.errorBanner, this.list);
    options.window.body.append(root);
  }

  /** AppGlue entry point: a process-table snapshot from the worker. */
  handle(payload: unknown): void {
    if (typeof payload !== 'object' || payload === null) return;
    const message = payload as { kind?: unknown; processes?: unknown; error?: unknown };
    if (message.kind !== 'render') return;
    const processes = Array.isArray(message.processes) ? (message.processes as ProcessInfo[]) : [];
    const error = typeof message.error === 'string' ? message.error : undefined;
    this.renderTable(processes, error);
  }

  private renderTable(processes: ProcessInfo[], error?: string): void {
    this.errorBanner.hidden = error === undefined;
    if (error !== undefined) this.errorBanner.textContent = error;
    this.list.replaceChildren();
    if (processes.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'nova-tm-empty';
      empty.textContent = 'No processes.';
      this.list.append(empty);
      return;
    }
    for (const info of processes) {
      const row = document.createElement('div');
      row.className = 'nova-tm-row';
      row.setAttribute('role', 'listitem');

      const pidCell = document.createElement('span');
      pidCell.className = 'nova-tm-pid';
      pidCell.textContent = String(info.pid);

      const nameCell = document.createElement('span');
      nameCell.className = 'nova-tm-name';
      nameCell.textContent = info.name;

      const stateCell = document.createElement('span');
      stateCell.className = 'nova-tm-state';
      stateCell.dataset.state = info.state;
      stateCell.textContent = info.state === 'hung' ? 'hung' : info.state === 'exited' ? 'exited' : 'running';
      if (info.exitCode !== undefined) stateCell.textContent += ` (code ${String(info.exitCode)})`;

      const metaCell = document.createElement('span');
      metaCell.className = 'nova-tm-meta';
      metaCell.textContent = info.state === 'exited' ? '' : formatUptime(info.startedAt);

      const actions = document.createElement('span');
      actions.className = 'nova-tm-actions';
      if (info.state !== 'exited') {
        const endButton = document.createElement('button');
        endButton.type = 'button';
        endButton.className = 'nova-tm-btn nova-tm-end';
        endButton.textContent = 'End';
        endButton.setAttribute('aria-label', `End ${info.name} (pid ${String(info.pid)}) — asks it to quit`);
        endButton.addEventListener('click', () => this.push({ kind: 'kill', pid: info.pid, signal: 'SIGTERM' }));
        const forceButton = document.createElement('button');
        forceButton.type = 'button';
        forceButton.className = 'nova-tm-btn nova-tm-force';
        forceButton.textContent = 'Force End';
        forceButton.setAttribute('aria-label', `Force end ${info.name} (pid ${String(info.pid)}) immediately`);
        forceButton.addEventListener('click', () => this.push({ kind: 'kill', pid: info.pid, signal: 'SIGKILL' }));
        actions.append(endButton, forceButton);
      }

      row.append(pidCell, nameCell, stateCell, metaCell, actions);
      this.list.append(row);
    }
  }

  private push(input: TaskInput): void {
    this.kernel.push(this.pid, 'ui', input);
  }
}