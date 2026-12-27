// Task Manager wire protocol. The worker owns the process table snapshot
// (`proc.ps`) and the kill channel (`proc.kill`); the glue renders rows and
// pushes refresh/kill requests back.

import type { ProcessInfo } from '../../kernel/syscalls';

/** Input pushed from the glue to the worker on the 'ui' topic. */
export type TaskInput =
  | { kind: 'refresh' }
  | { kind: 'kill'; pid: number; signal: 'SIGTERM' | 'SIGKILL' };

/** Render payload posted from the worker to the glue. */
export interface TaskRender {
  kind: 'render';
  processes: ProcessInfo[];
  /** Set when the snapshot itself failed (e.g. permission revoked). */
  error?: string;
}