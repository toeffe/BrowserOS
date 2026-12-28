// The NovaOS kernel. It owns the process table, spawns and terminates
// processes (each an isolated Web Worker with a private MessagePort), routes
// syscalls through the gateway (which enforces permissions), and watches
// process liveness so wedged apps are surfaced to the user instead of
// silently freezing the desktop.
//
// Everything an app can do to the outside world happens through a syscall;
// everything the kernel does to an app happens through signals, termination,
// or liveness pings.

import { AppHost, type AppHandle } from './app-host';
import type { EventBus } from './bus';
import { SyscallError } from './errors';
import { Gateway, type CallContext, type KernelFacade, type SyscallOutcome } from './gateway';
import { getManifest } from '../apps/registry';
import type { AppManifest, ProcessInfo, ProcessState } from './syscalls';
import type { KernelServices } from './services';
import type { PushTopic, WorkerMessage } from './wire';

export interface KernelOptions {
  bus: EventBus;
  /** Unmounted service domains answer ENOSYS. */
  services?: KernelServices;
  /** Override worker boot (tests inject fakes). Defaults to the real AppHost. */
  launch?: (manifest: AppManifest) => AppHandle;
  /** Resolve appId -> manifest. Defaults to the app registry. */
  resolveApp?: (appId: string) => AppManifest | undefined;
  /** Liveness watchdog tuning; defaults are production values. */
  liveness?: {
    intervalMs?: number;
    timeoutMs?: number;
    missThreshold?: number;
  };
  /** How long a SIGTERM'd process gets to exit cooperatively. */
  killGraceMs?: number;
}

interface ProcessRecord {
  pid: number;
  manifest: AppManifest;
  handle: AppHandle;
  state: ProcessState;
  startedAt: number;
  ready: boolean;
  /** Launch arguments delivered on init (and re-delivered on restart). */
  spawnArgs?: Record<string, unknown>;
  exitCode?: number;
  error?: string;
  /** Outstanding kernel-initiated liveness ping (negative id). */
  ping?: { id: number; sentAt: number };
  /** Consecutive liveness misses; drives the running -> hung transition. */
  missedPings: number;
  /** Set by sys.exit; the process is reaped once its reply has been posted. */
  pendingExitCode?: number;
  /** Pending SIGTERM grace deadline. */
  graceTimer?: number;
}

const DEFAULT_LIVENESS_INTERVAL_MS = 2_000;
const DEFAULT_LIVENESS_TIMEOUT_MS = 3_000;
const DEFAULT_MISS_THRESHOLD = 2;
const DEFAULT_KILL_GRACE_MS = 5_000;

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export class Kernel {
  private readonly bus: EventBus;
  private readonly resolveApp: (appId: string) => AppManifest | undefined;
  private readonly launch: (manifest: AppManifest) => AppHandle;
  private readonly livenessIntervalMs: number;
  private readonly livenessTimeoutMs: number;
  private readonly missThreshold: number;
  private readonly killGraceMs: number;
  private readonly gateway: Gateway;
  private readonly processes = new Map<number, ProcessRecord>();
  private readonly appListeners = new Set<(pid: number, payload: unknown) => void>();
  private nextPid = 1;
  private nextPingId = -1;
  private livenessTimer: number | undefined;
  private destroyed = false;

  constructor(options: KernelOptions) {
    this.bus = options.bus;
    this.resolveApp = options.resolveApp ?? getManifest;
    const host = new AppHost();
    host.setCrashHandler((manifest, error) => this.handleCrash(manifest, error));
    this.launch = options.launch ?? ((manifest) => host.launch(manifest));
    const liveness = options.liveness ?? {};
    this.livenessIntervalMs = liveness.intervalMs ?? DEFAULT_LIVENESS_INTERVAL_MS;
    this.livenessTimeoutMs = liveness.timeoutMs ?? DEFAULT_LIVENESS_TIMEOUT_MS;
    this.missThreshold = liveness.missThreshold ?? DEFAULT_MISS_THRESHOLD;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.gateway = new Gateway({ services: options.services ?? {}, facade: this.facade() });
  }

  /** Start the liveness watchdog. Idempotent. */
  start(): void {
    if (this.destroyed || this.livenessTimer !== undefined) return;
    this.livenessTimer = setInterval(() => this.livenessTick(), this.livenessIntervalMs);
  }

  /** Stop the liveness watchdog (used by destroy and by tests). */
  stop(): void {
    if (this.livenessTimer !== undefined) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = undefined;
    }
  }

  /**
   * Start an app. Returns its pid. `args` are launch arguments (e.g. which
   * file to open) delivered to the worker on its init message. Throws if the
   * worker cannot be booted; callers that reach this through proc.spawn get
   * the error as EIO.
   */
  spawn(manifest: AppManifest, args?: Record<string, unknown>): number {
    if (this.destroyed) throw new SyscallError('ESRCH', 'the kernel is shut down');
    const handle = this.launch(manifest);
    const pid = this.nextPid;
    this.nextPid += 1;
    const record: ProcessRecord = {
      pid,
      manifest,
      handle,
      state: 'running',
      startedAt: Date.now(),
      ready: false,
      missedPings: 0,
    };
    if (args !== undefined) record.spawnArgs = args;
    this.processes.set(pid, record);
    handle.port.onmessage = (event: MessageEvent) => {
      this.onWorkerMessage(record, event.data as WorkerMessage);
    };
    handle.port.start();
    handle.port.postMessage(
      args === undefined ? { kind: 'init', pid } : { kind: 'init', pid, args },
    );
    this.bus.emit('process:started', { pid, owner: 'user' });
    return pid;
  }

  /**
   * Dispatch one syscall on behalf of an arbitrary manifest, outside any
   * process. The dev/test shell bridge (`window.novaos`) uses this so tests
   * can drive syscalls with real permission checks; pid 0 marks the caller as
   * the shell, not an app.
   */
  callAs(manifest: AppManifest, callId: number, method: string, params: Record<string, unknown>): Promise<SyscallOutcome> {
    return this.gateway.call({ pid: 0, manifest }, callId, method, params);
  }

  /**
   * Restart an exited or hung process under the same pid. Running processes
   * are rejected with EBUSY.
   */
  restart(pid: number): number {
    const record = this.processes.get(pid);
    if (record === undefined) throw new SyscallError('ESRCH', `no process with pid ${String(pid)}`);
    if (record.state === 'running') throw new SyscallError('EBUSY', `process ${String(pid)} is still running`);
    const handle = this.launch(record.manifest);
    record.handle.worker.terminate();
    record.handle = handle;
    record.state = 'running';
    record.ready = false;
    record.missedPings = 0;
    delete record.pendingExitCode;
    delete record.exitCode;
    delete record.error;
    delete record.ping;
    if (record.graceTimer !== undefined) {
      clearTimeout(record.graceTimer);
      delete record.graceTimer;
    }
    handle.port.onmessage = (event: MessageEvent) => {
      this.onWorkerMessage(record, event.data as WorkerMessage);
    };
    handle.port.start();
    // The same launch arguments the original spawn got: a restarted app
    // comes back with the context it started in (e.g. the file it had open).
    handle.port.postMessage(
      record.spawnArgs === undefined
        ? { kind: 'init', pid }
        : { kind: 'init', pid, args: record.spawnArgs },
    );
    this.bus.emit('process:started', { pid, owner: 'user' });
    return pid;
  }

  /** Signal a process. SIGKILL is immediate; SIGTERM gets a grace period. */
  kill(pid: number, signal: 'SIGTERM' | 'SIGKILL'): { ok: boolean } {
    const record = this.processes.get(pid);
    if (record === undefined || record.state === 'exited') {
      throw new SyscallError('ESRCH', `no process with pid ${String(pid)}`);
    }
    if (signal === 'SIGKILL') {
      this.finalize(record, undefined, `killed (${signal})`);
    } else {
      record.handle.port.postMessage({ kind: 'signal', signal });
      record.graceTimer = setTimeout(() => {
        delete record.graceTimer;
        if (record.state !== 'exited') {
          this.finalize(record, undefined, `killed (${signal}, no cooperative exit)`);
        }
      }, this.killGraceMs);
    }
    return { ok: true };
  }

  /**
   * Deliver an asynchronous push (fs change events, etc.) to one process.
   * Unknown or exited pids are dropped silently — pushes are best-effort
   * notifications, never errors.
   */
  push(pid: number, topic: PushTopic, payload: unknown): void {
    const record = this.processes.get(pid);
    if (record === undefined || record.state === 'exited') return;
    record.handle.port.postMessage({ kind: 'push', topic, payload });
  }

  /**
   * Register a listener for `app` messages — the app-specific traffic a
   * worker sends its main-thread UI glue (render trees, input acknowledgements).
   * The kernel does not interpret payloads; it only routes them by pid.
   * Returns an unsubscribe function.
   */
  onAppMessage(listener: (pid: number, payload: unknown) => void): () => void {
    this.appListeners.add(listener);
    return () => {
      this.appListeners.delete(listener);
    };
  }

  /** The process table, oldest first. Exited processes stay for inspection. */
  snapshot(): ProcessInfo[] {
    const out: ProcessInfo[] = [];
    for (const record of this.processes.values()) {
      const info: ProcessInfo = {
        pid: record.pid,
        name: record.manifest.name,
        owner: 'user',
        state: record.state,
        startedAt: record.startedAt,
        permissions: [...record.manifest.permissions],
      };
      if (record.exitCode !== undefined) info.exitCode = record.exitCode;
      if (record.error !== undefined) info.error = record.error;
      out.push(info);
    }
    return out;
  }

  /** Terminate every process and stop the watchdog. The kernel is dead after this. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.stop();
    for (const record of [...this.processes.values()]) {
      this.finalize(record, undefined, 'kernel shutdown');
    }
  }

  /**
   * One round of the liveness watchdog: first reap overdue ping replies, then
   * ping every non-exited process that is not already waiting on a ping.
   * Reaping before sending means a missed ping is counted on the tick right
   * after its timeout, and two consecutive misses mark a running process hung;
   * a later reply resumes it. Exported so tests (and the Task Manager later)
   * can drive it deterministically.
   */
  livenessTick(): void {
    const now = Date.now();
    for (const record of this.processes.values()) {
      const outstanding = record.ping;
      if (outstanding === undefined) continue;
      if (now - outstanding.sentAt < this.livenessTimeoutMs) continue;
      delete record.ping;
      record.missedPings += 1;
      if (record.missedPings >= this.missThreshold && record.state === 'running') {
        record.state = 'hung';
        this.bus.emit('process:hung', { pid: record.pid, owner: 'user' });
      }
    }
    for (const record of this.processes.values()) {
      if (record.state === 'exited' || record.ping !== undefined) continue;
      const id = this.nextPingId;
      this.nextPingId -= 1;
      record.ping = { id, sentAt: now };
      record.handle.port.postMessage({ kind: 'syscall', id, method: 'sys.ping', params: {} });
    }
  }

  /** The kernel-internal half of the syscall table (proc.* and sys.*). */
  private facade(): KernelFacade {
    return {
      me: (context: CallContext): { pid: number; owner: string; permissions: string[] } => {
        const record = this.processes.get(context.pid);
        if (record === undefined) throw new SyscallError('ESRCH', 'the calling process is gone');
        return { pid: record.pid, owner: 'user', permissions: [...record.manifest.permissions] };
      },
      ps: (): { processes: ProcessInfo[] } => ({ processes: this.snapshot() }),
      kill: (pid: number, signal: 'SIGTERM' | 'SIGKILL'): { ok: boolean } => this.kill(pid, signal),
      spawn: (appId: string): { pid: number } => {
        const manifest = this.resolveApp(appId);
        if (manifest === undefined) throw new SyscallError('EINVAL', `unknown app "${appId}"`);
        try {
          const pid = this.spawn(manifest);
          return { pid };
        } catch (error) {
          throw new SyscallError('EIO', `failed to start "${manifest.id}": ${describeError(error)}`);
        }
      },
      exit: (context: CallContext, code: number): { ok: boolean } => {
        const record = this.processes.get(context.pid);
        if (record === undefined) throw new SyscallError('ESRCH', 'the calling process is gone');
        // Defer the reap until after the reply is posted (see dispatch), so
        // the worker observes its own exit acknowledgement.
        record.pendingExitCode = code;
        return { ok: true };
      },
      ping: (): { ok: boolean } => ({ ok: true }),
    };
  }

  private handleCrash(manifest: AppManifest, error: unknown): void {
    // Find the newest non-exited incarnation of this app and reap it.
    const records = [...this.processes.values()].reverse();
    for (const record of records) {
      if (record.manifest.id === manifest.id && record.state !== 'exited') {
        this.finalize(record, undefined, `crashed: ${describeError(error)}`);
        return;
      }
    }
  }

  private onWorkerMessage(record: ProcessRecord, message: WorkerMessage): void {
    switch (message.kind) {
      case 'ready': {
        record.ready = true;
        return;
      }
      case 'syscall': {
        void this.dispatch(record, message.id, message.method, message.params);
        return;
      }
      case 'sysreply': {
        // A reply to a kernel-initiated ping (negative ids).
        if (message.id < 0 && record.ping !== undefined && record.ping.id === message.id) {
          delete record.ping;
          record.missedPings = 0;
          if (record.state === 'hung') {
            record.state = 'running';
            this.bus.emit('process:resumed', { pid: record.pid, owner: 'user' });
          }
        }
        return;
      }
      case 'init':
      case 'signal':
      case 'push':
        // Worker-originated kinds the kernel does not expect; ignore.
        return;
      case 'app': {
        // App-specific traffic for the main-thread UI glue. The kernel is a
        // dumb router here: one broken listener must not starve the others.
        for (const listener of [...this.appListeners]) {
          try {
            listener(record.pid, message.payload);
          } catch (error) {
            console.error(`app message listener for pid ${String(record.pid)} failed`, error);
          }
        }
        return;
      }
    }
  }

  private async dispatch(
    record: ProcessRecord,
    callId: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const context: CallContext = { pid: record.pid, manifest: record.manifest };
    const outcome = await this.gateway.call(context, callId, method, params);
    if (record.state === 'exited') return; // process left while we were working
    const reply: WorkerMessage = outcome.ok
      ? { kind: 'sysreply', id: callId, ok: true, value: outcome.value }
      : { kind: 'sysreply', id: callId, ok: false, error: outcome.error };
    try {
      record.handle.port.postMessage(reply);
    } catch (error) {
      console.error(`failed to deliver syscall reply to pid ${String(record.pid)}`, error);
    }
    // sys.exit set pendingExitCode: the process left on its own terms. Reap
    // it now that the reply is on the wire.
    if (record.pendingExitCode !== undefined) {
      const code = record.pendingExitCode;
      delete record.pendingExitCode;
      this.finalize(record, code, undefined);
    }
  }

  private finalize(record: ProcessRecord, exitCode: number | undefined, error: string | undefined): void {
    if (record.state === 'exited') return;
    record.state = 'exited';
    if (exitCode !== undefined) record.exitCode = exitCode;
    if (error !== undefined) record.error = error;
    if (record.graceTimer !== undefined) {
      clearTimeout(record.graceTimer);
      delete record.graceTimer;
    }
    delete record.pendingExitCode;
    delete record.ping;
    try {
      record.handle.worker.terminate();
    } catch (error) {
      console.error(`failed to terminate worker for pid ${String(record.pid)}`, error);
    }
    try {
      record.handle.port.close();
    } catch (error) {
      console.error(`failed to close port for pid ${String(record.pid)}`, error);
    }
    const payload: { pid: number; owner: string; code?: number; error?: string } = {
      pid: record.pid,
      owner: 'user',
    };
    if (exitCode !== undefined) payload.code = exitCode;
    if (error !== undefined) payload.error = error;
    this.bus.emit('process:exited', payload);
  }
}
