// NovaOS boot entry. Phase 2: the kernel from phase 1 plus the virtual file
// system — an in-memory tree, write-through IndexedDB persistence, quota,
// trash, and watches that push change events to the processes that asked.
// This page is still the kernel console: a live boot log (now including fs
// events) and a process table driven by kernel events.

import { EventBus } from './kernel/bus';
import { Kernel } from './kernel/kernel';
import { FsService } from './fs/service';
import { IndexedDbStore } from './fs/store';
import './styles/base.css';

const root = document.getElementById('root');
if (root === null) {
  throw new Error('index.html is missing #root — cannot boot NovaOS');
}

// ---------------------------------------------------------------- DOM shell

const header = document.createElement('header');
header.className = 'console-header';
const title = document.createElement('h1');
title.textContent = 'NovaOS';
const tag = document.createElement('span');
tag.className = 'tag';
tag.textContent = 'kernel console — phase 2 (kernel + virtual file system)';
header.append(title, tag);

const logSection = document.createElement('section');
logSection.className = 'console-section';
const logHeading = document.createElement('h2');
logHeading.textContent = 'Boot log';
const logList = document.createElement('ul');
logList.className = 'boot-log';
logSection.append(logHeading, logList);

const procSection = document.createElement('section');
procSection.className = 'console-section';
const procHeading = document.createElement('h2');
procHeading.textContent = 'Processes';
const procTable = document.createElement('table');
procTable.className = 'proc-table';
const procBody = document.createElement('tbody');
procTable.append(procBody);
const procEmpty = document.createElement('p');
procEmpty.className = 'proc-empty';
procEmpty.textContent = 'No processes.';
procSection.append(procHeading, procTable, procEmpty);

root.append(header, logSection, procSection);

// ---------------------------------------------------------------- boot log

function stamp(): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function logLine(text: string): void {
  const li = document.createElement('li');
  const time = document.createElement('span');
  time.className = 'time';
  time.textContent = stamp();
  li.append(time, document.createTextNode(text));
  logList.append(li);
}

// ---------------------------------------------------------------- process table

function renderProcesses(): void {
  const processes = kernel.snapshot();
  procTable.hidden = processes.length === 0;
  procEmpty.hidden = processes.length !== 0;
  procBody.replaceChildren();
  if (processes.length === 0) return;
  const head = document.createElement('tr');
  for (const label of ['PID', 'App', 'State', 'Started', 'Permissions', 'Exit']) {
    const th = document.createElement('th');
    th.textContent = label;
    head.append(th);
  }
  procBody.append(head);
  for (const info of processes) {
    const row = document.createElement('tr');
    const cells: HTMLTableCellElement[] = [];
    const pidCell = document.createElement('td');
    pidCell.textContent = String(info.pid);
    const nameCell = document.createElement('td');
    nameCell.textContent = info.name;
    const stateCell = document.createElement('td');
    stateCell.textContent = info.state;
    stateCell.className = `state-${info.state}`;
    const startedCell = document.createElement('td');
    startedCell.textContent = new Date(info.startedAt).toLocaleTimeString();
    const permsCell = document.createElement('td');
    permsCell.textContent = info.permissions.length === 0 ? '—' : info.permissions.join(', ');
    const exitCell = document.createElement('td');
    exitCell.textContent =
      info.state === 'exited' ? (info.error ?? `code ${String(info.exitCode ?? 0)}`) : '—';
    cells.push(pidCell, nameCell, stateCell, startedCell, permsCell, exitCell);
    row.append(...cells);
    procBody.append(row);
  }
}

// ---------------------------------------------------------------- boot

const bus = new EventBus();
const fsService = new FsService({ store: new IndexedDbStore(), bus });
const kernel = new Kernel({ bus, services: { fs: fsService } });

bus.subscribe('fs:changed', ({ path, op }) => {
  logLine(`fs ${op}: ${path}`);
  for (const watcher of fsService.watchersFor(path)) {
    kernel.push(watcher.pid, 'fs', { path, op });
  }
});

bus.subscribe('process:started', ({ pid, owner }) => {
  logLine(`process ${String(pid)} started (user ${owner})`);
  renderProcesses();
});
bus.subscribe('process:exited', ({ pid, code, error }) => {
  const detail = error ?? (code !== undefined ? `exit code ${String(code)}` : 'exit');
  logLine(`process ${String(pid)} exited — ${detail}`);
  renderProcesses();
});
bus.subscribe('process:hung', ({ pid }) => {
  logLine(`process ${String(pid)} is not answering liveness pings — marked hung`);
  renderProcesses();
});
bus.subscribe('process:resumed', ({ pid }) => {
  logLine(`process ${String(pid)} answered a ping again — resumed`);
  renderProcesses();
});

logLine('NovaOS kernel online — process table, gateway and event bus initialised');
logLine('syscall permissions enforced per manifest (EPERM on missing capabilities)');
logLine('liveness watchdog armed: hung processes are surfaced, never silently ignored');
logLine('virtual file system mounted — write-through IndexedDB persistence, seeded on first boot');
logLine('fs watches push change events to the exact processes that registered them');
renderProcesses();

kernel.start();

// Clean shutdown: when the tab goes away, every worker and port goes with it.
window.addEventListener('pagehide', () => {
  kernel.stop();
});
