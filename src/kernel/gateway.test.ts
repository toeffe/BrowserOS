// Gateway dispatch tests: unknown methods, permission gates, service routing,
// error translation, the in-flight deadline, and the kernel facade wiring.

import { describe, expect, it } from 'vitest';
import { SyscallError } from './errors';
import { Gateway, type CallContext, type KernelFacade } from './gateway';
import type { Capability } from './syscalls';
import type { KernelServices, SystemService } from './services';

import type { AppManifest } from './syscalls';

type Manifest = AppManifest;

const ALL_CAPS: Capability[] = [
  'fs.read',
  'fs.write',
  'fs.delete',
  'proc.view',
  'proc.control',
  'proc.spawn',
  'notify',
  'storage',
  'storage.admin',
  'ui.dialog',
  'ui.launch',
  'ui.windows',
  'ui.appearance',
  'ai.llm',
  'ai.speech',
  'ai.mic',
];

function manifestWith(permissions: Capability[], id = 'test-app'): Manifest {
  return { id, name: 'Test', icon: '', description: '', keywords: [], permissions };
}

function context(permissions: Capability[] = ALL_CAPS): CallContext {
  return { pid: 7, manifest: manifestWith(permissions) };
}

interface FakeService extends SystemService {
  calls: Array<{ method: string; params: Record<string, unknown> }>;
}

function fakeService(handler?: (method: string, params: Record<string, unknown>) => Promise<unknown>): FakeService {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  return {
    calls,
    handle(method: string, params: Record<string, unknown>): Promise<unknown> {
      calls.push({ method, params });
      return handler ? handler(method, params) : Promise.resolve({ echo: { method, params } });
    },
  };
}

interface RecordedFacade extends KernelFacade {
  calls: string[];
}

function fakeFacade(): RecordedFacade {
  const calls: string[] = [];
  return {
    calls,
    me(ctx: CallContext): unknown {
      calls.push('me');
      return { pid: ctx.pid, owner: 'user', permissions: ctx.manifest.permissions };
    },
    ps(): unknown {
      calls.push('ps');
      return [{ pid: 7, name: 'Test', owner: 'user', state: 'running', startedAt: 0, permissions: [] }];
    },
    kill(pid: number, signal: string): unknown {
      calls.push('kill');
      return { ok: true, pid, signal };
    },
    spawn(appId: string): unknown {
      calls.push('spawn');
      return { pid: 42, appId };
    },
    exit(ctx: CallContext, code: number): unknown {
      calls.push('exit');
      return { ok: true, code, pid: ctx.pid };
    },
    ping(): unknown {
      calls.push('ping');
      return { ok: true };
    },
  };
}

function makeGateway(options: {
  services?: Partial<Record<'fs' | 'notify' | 'storage' | 'ui' | 'ai', FakeService>>;
  facade?: RecordedFacade;
  deadlineMs?: number;
}): Gateway {
  const facade = options.facade ?? fakeFacade();
  const services: KernelServices = {};
  const fs = options.services?.['fs'];
  if (fs !== undefined) services.fs = fs;
  const notify = options.services?.['notify'];
  if (notify !== undefined) services.notify = notify;
  const storage = options.services?.['storage'];
  if (storage !== undefined) services.storage = storage;
  const ui = options.services?.['ui'];
  if (ui !== undefined) services.ui = ui;
  const ai = options.services?.['ai'];
  if (ai !== undefined) services.ai = ai;
  return new Gateway({
    services,
    facade,
    ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
  });
}

describe('gateway dispatch', () => {
  it('rejects unknown methods with EINVAL', async () => {
    const gateway = makeGateway({});
    const outcome = await gateway.call(context(), 1, 'fs.definitelyNot', {});
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe('EINVAL');
  });

  it('refuses calls the manifest is not allowed to make, before touching any service', async () => {
    const fs = fakeService();
    const gateway = makeGateway({ services: { fs } });
    const outcome = await gateway.call(context(['proc.view']), 2, 'fs.read', { path: '/etc/passwd' });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('EPERM');
      expect(outcome.error.message).toContain('fs.read');
    }
    expect(fs.calls).toHaveLength(0); // the service was never reached
  });

  it('answers ENOSYS when the domain has no mounted service', async () => {
    const gateway = makeGateway({}); // no services at all
    const outcome = await gateway.call(context(), 3, 'fs.stat', { path: '/' });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe('ENOSYS');
  });

  it('routes to the mounted service and returns its value', async () => {
    const fs = fakeService(async () => ({ data: new Uint8Array([1, 2, 3]), meta: { type: 'file', size: 3, mtime: 0, mode: '644', owner: 'user' } }));
    const gateway = makeGateway({ services: { fs } });
    const outcome = await gateway.call(context(), 4, 'fs.read', { path: '/note.txt' });
    expect(outcome.ok).toBe(true);
    expect(fs.calls).toHaveLength(1);
    expect(fs.calls[0]?.method).toBe('fs.read');
  });

  it('translates SyscallError from a service into the failure outcome', async () => {
    const fs = fakeService(async () => {
      throw new SyscallError('ENOENT', 'no such file: /missing.txt');
    });
    const gateway = makeGateway({ services: { fs } });
    const outcome = await gateway.call(context(), 5, 'fs.read', { path: '/missing.txt' });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe('ENOENT');
  });

  it('translates generic service errors into EIO', async () => {
    const fs = fakeService(async () => {
      throw new Error('disk on fire');
    });
    const gateway = makeGateway({ services: { fs } });
    const outcome = await gateway.call(context(), 6, 'fs.write', { path: '/x', data: new Uint8Array() });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe('EIO');
  });

  it('kills a wedged service at the deadline instead of hanging forever', async () => {
    const fs = fakeService(() => new Promise<never>(() => {})); // never resolves
    const gateway = makeGateway({ services: { fs }, deadlineMs: 40 });
    const started = Date.now();
    const outcome = await gateway.call(context(), 7, 'fs.read', { path: '/slow' });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('EIO');
      expect(outcome.error.message).toContain('deadline');
    }
    expect(Date.now() - started).toBeLessThan(2_000); // it did not hang
    expect(gateway.pendingCalls()).toBe(0); // in-flight bookkeeping cleaned up
  });

  it('tracks in-flight calls while they run', async () => {
    let release: (() => void) | undefined;
    const fs = fakeService(() => new Promise<unknown>((resolve) => {
      release = () => resolve({ done: true });
    }));
    const gateway = makeGateway({ services: { fs }, deadlineMs: 5_000 });
    const pending = gateway.call(context(), 8, 'fs.read', { path: '/x' });
    // Let the call start and park on the service.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(gateway.pendingCalls()).toBe(1);
    release?.();
    const outcome = await pending;
    expect(outcome.ok).toBe(true);
    expect(gateway.pendingCalls()).toBe(0);
  });

  it('ui.confirm is exempt from the deadline: it waits on a human, not a timer', async () => {
    let release: (() => void) | undefined;
    const ui = fakeService(() => new Promise<unknown>((resolve) => {
      release = () => resolve({ confirmed: true });
    }));
    const gateway = makeGateway({ services: { ui }, deadlineMs: 40 });
    const pending = gateway.call(context(), 21, 'ui.confirm', { title: 't', message: 'm' });
    // Sit well past the deadline: the call must still be in flight, not dead.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(gateway.pendingCalls()).toBe(1);
    release?.();
    const outcome = await pending;
    expect(outcome.ok).toBe(true);
    expect(gateway.pendingCalls()).toBe(0);
  });

  it('the deadline still applies to every other service method', async () => {
    const ui = fakeService(() => new Promise<never>(() => {})); // never resolves
    const gateway = makeGateway({ services: { ui }, deadlineMs: 40 });
    const outcome = await gateway.call(context(), 22, 'ui.apps', {});
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('EIO');
      expect(outcome.error.message).toContain('deadline');
    }
    expect(gateway.pendingCalls()).toBe(0);
  });
});

describe('gateway kernel facade routing', () => {
  it('proc.me returns the caller identity from the facade', async () => {
    const facade = fakeFacade();
    const gateway = makeGateway({ facade });
    const outcome = await gateway.call({ pid: 7, manifest: manifestWith(ALL_CAPS) }, 9, 'proc.me', {});
    expect(outcome.ok).toBe(true);
    expect(facade.calls).toContain('me');
  });

  it('proc.ps routes to the facade', async () => {
    const facade = fakeFacade();
    const gateway = makeGateway({ services: {}, facade });
    const outcome = await gateway.call(context(), 10, 'proc.ps', {});
    expect(outcome.ok).toBe(true);
    expect(facade.calls).toContain('ps');
  });

  it('proc.kill validates its parameters before reaching the facade', async () => {
    const facade = fakeFacade();
    const gateway = makeGateway({ facade });
    const noPid = await gateway.call(context(), 11, 'proc.kill', {});
    expect(noPid.ok).toBe(false);
    if (!noPid.ok) expect(noPid.error.code).toBe('EINVAL');
    const badSignal = await gateway.call(context(), 12, 'proc.kill', { pid: 3, signal: 'SIGHUP' });
    expect(badSignal.ok).toBe(false);
    if (!badSignal.ok) expect(badSignal.error.code).toBe('EINVAL');
    const good = await gateway.call(context(), 13, 'proc.kill', { pid: 3, signal: 'SIGKILL' });
    expect(good.ok).toBe(true);
    expect(facade.calls).toContain('kill');
  });

  it('proc.spawn validates appId and routes to the facade', async () => {
    const facade = fakeFacade();
    const gateway = makeGateway({ facade });
    const bad = await gateway.call(context(), 14, 'proc.spawn', { appId: 42 });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe('EINVAL');
    const good = await gateway.call(context(), 15, 'proc.spawn', { appId: 'terminal' });
    expect(good.ok).toBe(true);
    expect(facade.calls).toContain('spawn');
  });

  it('sys.exit passes the caller context and exit code to the facade', async () => {
    const facade = fakeFacade();
    const gateway = makeGateway({ facade });
    const bad = await gateway.call(context(), 16, 'sys.exit', {});
    expect(bad.ok).toBe(false);
    const good = await gateway.call(context(), 17, 'sys.exit', { code: 0 });
    expect(good.ok).toBe(true);
    expect(facade.calls).toContain('exit');
  });

  it('sys.ping is answered by the facade', async () => {
    const facade = fakeFacade();
    const gateway = makeGateway({ facade });
    const outcome = await gateway.call(context(), 18, 'sys.ping', {});
    expect(outcome.ok).toBe(true);
    expect(facade.calls).toContain('ping');
  });

  it('proc.* and sys.* need no service mounted', async () => {
    const gateway = makeGateway({ services: {}, facade: fakeFacade() });
    const me = await gateway.call(context(), 19, 'proc.me', {});
    expect(me.ok).toBe(true);
    const ping = await gateway.call(context(), 20, 'sys.ping', {});
    expect(ping.ok).toBe(true);
  });
});

describe('ai service routing', () => {
  it('routes ai.* to the mounted ai service and returns its value', async () => {
    const ai = fakeService(async () => ({ ok: true }));
    const gateway = makeGateway({ services: { ai } });
    const outcome = await gateway.call(context(), 23, 'ai.load', { modelId: 'minimind-3' });
    expect(outcome.ok).toBe(true);
    expect(ai.calls).toHaveLength(1);
    expect(ai.calls[0]?.method).toBe('ai.load');
  });

  it('ai calls answer at once, so a strict deadline never kills them', async () => {
    // The real ai service resolves immediately and pushes results later;
    // even a 1 ms deadline must not fire for that shape.
    const ai = fakeService(async () => ({ ok: true }));
    const gateway = makeGateway({ services: { ai }, deadlineMs: 1 });
    const started = Date.now();
    const outcome = await gateway.call(context(), 24, 'ai.generate', {
      jobId: 'job-1',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(outcome.ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(100);
    expect(gateway.pendingCalls()).toBe(0);
  });

  it('a second concurrent generation comes back as EBUSY', async () => {
    const ai = fakeService(async () => {
      throw new SyscallError('EBUSY', 'a generation is already running');
    });
    const gateway = makeGateway({ services: { ai } });
    const outcome = await gateway.call(context(), 25, 'ai.generate', { jobId: 'job-2' });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe('EBUSY');
  });

  it('ai.* is ENOSYS when the ai service is not mounted', async () => {
    const gateway = makeGateway({});
    const outcome = await gateway.call(context(), 26, 'ai.listen', { on: true });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe('ENOSYS');
  });

  it('ai.* is refused without the matching capability', async () => {
    const ai = fakeService();
    const gateway = makeGateway({ services: { ai } });
    const outcome = await gateway.call(context(['ui.launch']), 27, 'ai.speak', { text: 'hello' });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('EPERM');
      expect(outcome.error.message).toContain('ai.speech');
    }
    expect(ai.calls).toHaveLength(0); // the service was never reached
  });
});

describe('notify and storage routing', () => {
  it('routes notify.show to the mounted notify service', async () => {
    const notify = fakeService(async () => ({ ok: true }));
    const gateway = makeGateway({ services: { notify } });
    const outcome = await gateway.call(context(), 28, 'notify.show', { title: 't', message: 'm' });
    expect(outcome.ok).toBe(true);
    expect(notify.calls[0]?.method).toBe('notify.show');
  });

  it('routes storage.usage to the mounted storage service', async () => {
    const storage = fakeService(async () => ({ usage: 1, quota: 2, reported: true }));
    const gateway = makeGateway({ services: { storage } });
    const outcome = await gateway.call(context(), 29, 'storage.usage', {});
    expect(outcome.ok).toBe(true);
    expect(storage.calls[0]?.method).toBe('storage.usage');
  });

  it('notify.* and storage.* are ENOSYS when their services are not mounted', async () => {
    const gateway = makeGateway({});
    const note = await gateway.call(context(), 30, 'notify.show', { title: 't', message: 'm' });
    expect(note.ok).toBe(false);
    if (!note.ok) expect(note.error.code).toBe('ENOSYS');
    const usage = await gateway.call(context(), 31, 'storage.usage', {});
    expect(usage.ok).toBe(false);
    if (!usage.ok) expect(usage.error.code).toBe('ENOSYS');
  });

  it('refuses notify and storage without the matching capabilities', async () => {
    const notify = fakeService();
    const storage = fakeService();
    const gateway = makeGateway({ services: { notify, storage } });
    const note = await gateway.call(context(['fs.read']), 32, 'notify.show', { title: 't', message: 'm' });
    expect(note.ok).toBe(false);
    if (!note.ok) expect(note.error.code).toBe('EPERM');
    const usage = await gateway.call(context(['storage']), 33, 'storage.reset', {});
    expect(usage.ok).toBe(false);
    if (!usage.ok) expect(usage.error.code).toBe('EPERM'); // storage.admin is a separate cap
  });
});
