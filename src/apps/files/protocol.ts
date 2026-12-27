// The Files app's wire protocol between the listing worker and the
// main-thread glue. The worker owns the current directory, the navigation
// history and every fs call; the glue renders the Explorer-style chrome
// (breadcrumb, sidebar, columns) and turns clicks into input pushes. Opening
// a file is a two-step dance: the worker emits `open` with the full path and
// the glue launches the Text Editor with it (kernel-side launch args).

import type { DirEntry } from '../../kernel/syscalls';

/** The four Explorer columns a listing can be sorted by. */
export type SortKey = 'name' | 'mtime' | 'type' | 'size';
export type SortDir = 'asc' | 'desc';

/** Worker -> glue: the current directory's listing (or an error banner). */
export interface FilesRender {
  kind: 'render';
  /** The directory currently shown; the glue derives the breadcrumb. */
  path: string;
  entries: DirEntry[];
  /** Active column sort, so the header can show its arrow. */
  sortKey: SortKey;
  sortDir: SortDir;
  /** Navigation history state for the back/forward buttons. */
  canBack: boolean;
  canForward: boolean;
  /** Set when the listing failed (missing directory, permission, ...). */
  error?: string;
}

/** Worker -> glue: the user opened a file; launch the editor on it. */
export interface FilesOpen {
  kind: 'open';
  path: string;
}

/** Glue -> worker: one user action. */
export type FilesInput =
  | { kind: 'activate'; name: string }
  /** Show an absolute path (sidebar, breadcrumb); records navigation history. */
  | { kind: 'goto'; path: string }
  | { kind: 'back' }
  | { kind: 'forward' }
  | { kind: 'up' }
  /** Sort by `key`; sending the active key again flips its direction. */
  | { kind: 'sort'; key: SortKey }
  | { kind: 'new-file' }
  | { kind: 'refresh' };
