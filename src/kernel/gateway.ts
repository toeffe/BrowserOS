// The syscall gateway sits between process ports and the things that
// implement syscalls. Every call goes through four gates:
//   1. the method must exist in the syscall table,
//   2. the caller's manifest must declare every required capability,
//   3. the domain must have a mounted service (or be kernel-internal),
//   4. the call must finish within the deadline — a wedged service can never
//      block a process forever.
// In-flight calls are tracked so the kernel (and tests) can observe backlog.

import { checkCall } from './permissions';
import { SyscallError } from './errors';
import type { SyscallFailure } from './errors';
import { SYSCALL_PERMISSIONS } from './syscalls';
import type { PermissionSpec, SysMethod } from './syscalls';
import type { CallContext, KernelServices, SystemService } from './services';

// CallContext lives in services.ts (services need it); re-exported here
// because the kernel and its tests import it alongside the gateway types.
export type { CallContext };

/**
 * proc.* and sys.* methods are kernel-internal; the kernel implements this
 * facade and the gateway routes those domains to it. `context` is passed
 * where the kernel needs to know which process is calling (proc.me, sys.exit).
 */
export interface KernelFacade {
  me(context: CallContext): Promise<unknown> | unknown;
  ps(): Promise<unknown> | unknown;
  kill(pid: number, signal: string): Promise<unknown> | unknown;
  spawn(appId: string): Promise<unknown> | unknown;
  exit(context: CallContext, code: number): Promise<unknown> | unknown;
  ping(): Promise<unknown> | unknown;
}

export type SyscallOutcome = { ok: true; value: unknown } | { ok: false; error: SyscallFailure };

const DEFAULT_DEADLINE_MS = 10_000;

function failure(code: SyscallFailure['code'], message: string): SyscallOutcome {
  return { ok: false, error: { code, message } };
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export class Gateway {
  private readonly services: KernelServices;
  private readonly facade: KernelFacade;
  private readonly deadlineMs: number;
  private readonly inFlight = new Map<string, { method: string; startedAt: number }>();

  constructor(options: { services: KernelServices; facade: KernelFacade; deadlineMs?: number }) {
    this.services = options.services;
    this.facade = options.facade;
    this.deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  }

  /** Number of calls currently in flight across all processes. */
  pendingCalls(): number {
    return this.inFlight.size;
  }

  /**
   * Dispatch one syscall. Never throws: every failure mode is a returned
   * `{ ok: false, error }` outcome, which the kernel forwards verbatim to the
   * calling worker.
   */
  async call(
    context: CallContext,
    callId: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<SyscallOutcome> {
    // 1. Known method?
    if (!Object.hasOwn(SYSCALL_PERMISSIONS, method)) {
      return failure('EINVAL', `unknown syscall "${method}"`);
    }
    const permission: PermissionSpec = SYSCALL_PERMISSIONS[method as SysMethod];

    // 2. Manifest permissions.
    const check = checkCall(context.manifest, method as SysMethod, permission);
    if (!check.ok) {
      return failure('EPERM', `app "${context.manifest.id}" lacks capability: ${check.missing.join(', ')}`);
    }

    const key = `${context.pid}#${callId}`;
    this.inFlight.set(key, { method, startedAt: Date.now() });
    try {
      const domain = method.split('.')[0] ?? '';
      let value: unknown;
      switch (domain) {
        case 'proc':
        case 'sys': {
          value = await this.withDeadline(this.callFacade(context, method as SysMethod, params), method);
          break;
        }
        default: {
          const service = this.serviceFor(domain);
          if (service === null) {
            return failure('ENOSYS', `no service is mounted for "${method}"`);
          }
          // ui.confirm waits on a human; a deadline would answer for them.
          // Every other call keeps the deadline — a wedged service can never
          // block a process forever.
          const call = service.handle(method, params, context);
          value = method === 'ui.confirm' ? await call : await this.withDeadline(call, method);
          break;
        }
      }
      return { ok: true, value };
    } catch (error) {
      const error2 = SyscallError.from(error);
      return failure(error2.code, error2.message);
    } finally {
      this.inFlight.delete(key);
    }
  }

  private serviceFor(domain: string): SystemService | null {
    switch (domain) {
      case 'fs':
        return this.services.fs ?? null;
      case 'notify':
        return this.services.notify ?? null;
      case 'storage':
        return this.services.storage ?? null;
      case 'ui':
        return this.services.ui ?? null;
      case 'ai':
        return this.services.ai ?? null;
      default:
        return null;
    }
  }

  private async callFacade(context: CallContext, method: SysMethod, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'proc.me':
        return this.facade.me(context);
      case 'proc.ps':
        return this.facade.ps();
      case 'proc.kill': {
        const pid = asNumber(params['pid']);
        if (pid === null) throw new SyscallError('EINVAL', 'proc.kill requires a numeric "pid"');
        const signal = params['signal'];
        if (signal !== undefined && signal !== 'SIGTERM' && signal !== 'SIGKILL') {
          throw new SyscallError('EINVAL', `proc.kill: unknown signal "${String(signal)}"`);
        }
        return this.facade.kill(pid, signal === undefined ? 'SIGTERM' : signal);
      }
      case 'proc.spawn': {
        const appId = asString(params['appId']);
        if (appId === null) throw new SyscallError('EINVAL', 'proc.spawn requires a string "appId"');
        return this.facade.spawn(appId);
      }
      case 'sys.exit': {
        const code = asNumber(params['code']);
        if (code === null) throw new SyscallError('EINVAL', 'sys.exit requires a numeric "code"');
        return this.facade.exit(context, code);
      }
      case 'sys.ping':
        return this.facade.ping();
      default:
        // Unreachable: every SysMethod is handled above or rejected earlier.
        throw new SyscallError('EINVAL', `unhandled kernel method "${method}"`);
    }
  }

  private async withDeadline(promise: Promise<unknown>, method: string): Promise<unknown> {
    let timer: number | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new SyscallError('EIO', `syscall "${method}" exceeded the ${String(this.deadlineMs)} ms deadline`));
          }, this.deadlineMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
