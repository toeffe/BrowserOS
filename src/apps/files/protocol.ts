// The Files app's wire protocol between the listing worker and the
// main-thread glue. The worker owns the current directory and all file I/O;
// the glue renders rows and turns clicks into `activate` pushes. Opening a
// file is a two-step dance: the worker emits `open` with the full path and
// the glue launches the Text Editor with it (kernel-side launch args).

import type { DirEntry } from '../../kernel/syscalls';

/** Worker -> glue: the current directory's listing (or an error banner). */
export interface FilesRender {
  kind: 'render';
  /** The directory currently shown, for the path bar. */
  path: string;
  entries: DirEntry[];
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
  | { kind: 'up' }
  | { kind: 'new-file' }
  | { kind: 'refresh' };
