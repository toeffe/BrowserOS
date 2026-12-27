// Domain types + the typed syscall table. The table is the single source of
// truth for: which methods exist, their parameter/result shapes, and which
// capability each method requires. The kernel gateway, the worker client and
// the permission tests all derive from it.

export type Capability =
  | 'fs.read'
  | 'fs.write'
  | 'fs.delete'
  | 'proc.view'
  | 'proc.control'
  | 'proc.spawn'
  | 'notify'
  | 'storage'
  | 'storage.admin'
  | 'ui.dialog'
  | 'ui.launch';

export interface FileMeta {
  type: 'file' | 'dir';
  size: number;
  /** Epoch milliseconds of last modification. */
  mtime: number;
  /** Cosmetic mode string, e.g. "644" or "755". */
  mode: string;
  owner: string;
}

export interface DirEntry {
  name: string;
  type: 'file' | 'dir';
  size: number;
  mtime: number;
}

export type ProcessState = 'running' | 'hung' | 'exited';

export interface ProcessInfo {
  pid: number;
  /** App display name, from the manifest. */
  name: string;
  owner: string;
  state: ProcessState;
  startedAt: number;
  exitCode?: number;
  error?: string;
  permissions: Capability[];
}

export interface AppManifest {
  id: string;
  name: string;
  /** Inline SVG markup for the app icon (original geometric identity). */
  icon: string;
  description: string;
  keywords: string[];
  permissions: Capability[];
}

export interface NotifyNotification {
  title: string;
  message: string;
  level: 'info' | 'warn' | 'error';
}

/** A method that takes no arguments. */
export type NoArgs = Record<string, never>;

export type PermissionSpec = Capability | readonly Capability[] | null;

export interface SyscallSpec<P, R, Perm extends PermissionSpec> {
  params: P;
  result: R;
  permission: Perm;
}

export interface SyscallTable {
  'fs.read': SyscallSpec<{ path: string }, { data: Uint8Array; meta: FileMeta }, 'fs.read'>;
  'fs.write': SyscallSpec<{ path: string; data: Uint8Array }, { ok: boolean }, 'fs.write'>;
  'fs.append': SyscallSpec<{ path: string; data: Uint8Array }, { ok: boolean }, 'fs.write'>;
  'fs.stat': SyscallSpec<{ path: string }, FileMeta, 'fs.read'>;
  'fs.readdir': SyscallSpec<{ path: string }, { entries: DirEntry[] }, 'fs.read'>;
  'fs.mkdir': SyscallSpec<{ path: string; recursive?: boolean }, { ok: boolean }, 'fs.write'>;
  'fs.rmdir': SyscallSpec<{ path: string; recursive?: boolean }, { ok: boolean }, 'fs.delete'>;
  'fs.unlink': SyscallSpec<{ path: string }, { ok: boolean }, 'fs.delete'>;
  'fs.rename': SyscallSpec<{ from: string; to: string }, { ok: boolean }, 'fs.write'>;
  'fs.copy': SyscallSpec<{ from: string; to: string }, { bytes: number }, readonly ['fs.read', 'fs.write']>;
  'fs.trash': SyscallSpec<{ path: string }, { path: string }, 'fs.delete'>;
  'fs.watch': SyscallSpec<{ path: string }, { watchId: number }, 'fs.read'>;
  'fs.unwatch': SyscallSpec<{ watchId: number }, { ok: boolean }, 'fs.read'>;
  'proc.ps': SyscallSpec<NoArgs, { processes: ProcessInfo[] }, 'proc.view'>;
  'proc.kill': SyscallSpec<{ pid: number; signal?: 'SIGTERM' | 'SIGKILL' }, { ok: boolean }, 'proc.control'>;
  'proc.spawn': SyscallSpec<{ appId: string }, { pid: number }, 'proc.spawn'>;
  'proc.me': SyscallSpec<NoArgs, { pid: number; owner: string; permissions: Capability[] }, null>;
  'sys.exit': SyscallSpec<{ code: number }, { ok: boolean }, null>;
  'sys.ping': SyscallSpec<NoArgs, { ok: boolean }, null>;
  'notify.show': SyscallSpec<{ title: string; message: string; level?: 'info' | 'warn' | 'error' }, { ok: boolean }, 'notify'>;
  'storage.usage': SyscallSpec<NoArgs, { usage: number; quota: number; reported: boolean }, 'storage'>;
  'storage.reset': SyscallSpec<NoArgs, { ok: boolean }, 'storage.admin'>;
  'ui.confirm': SyscallSpec<{ title: string; message: string; confirmLabel?: string; cancelLabel?: string }, { confirmed: boolean }, 'ui.dialog'>;
  'ui.open': SyscallSpec<{ appId: string }, { ok: boolean }, 'ui.launch'>;
}

export type SysMethod = keyof SyscallTable;

/**
 * Runtime source of truth for which capability each method requires.
 * Must stay in sync with `SyscallTable` (the permission tests verify the
 * method list, and the gateway reads this map on every call).
 */
export const SYSCALL_PERMISSIONS: { [K in SysMethod]: PermissionSpec } = {
  'fs.read': 'fs.read',
  'fs.write': 'fs.write',
  'fs.append': 'fs.write',
  'fs.stat': 'fs.read',
  'fs.readdir': 'fs.read',
  'fs.mkdir': 'fs.write',
  'fs.rmdir': 'fs.delete',
  'fs.unlink': 'fs.delete',
  'fs.rename': 'fs.write',
  'fs.copy': ['fs.read', 'fs.write'],
  'fs.trash': 'fs.delete',
  'fs.watch': 'fs.read',
  'fs.unwatch': 'fs.read',
  'proc.ps': 'proc.view',
  'proc.kill': 'proc.control',
  'proc.spawn': 'proc.spawn',
  'proc.me': null,
  'sys.exit': null,
  'sys.ping': null,
  'notify.show': 'notify',
  'storage.usage': 'storage',
  'storage.reset': 'storage.admin',
  'ui.confirm': 'ui.dialog',
  'ui.open': 'ui.launch',
};

export const SYSCALL_METHODS = Object.keys(SYSCALL_PERMISSIONS) as SysMethod[];