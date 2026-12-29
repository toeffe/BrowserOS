// Kernel lifecycle tests with fake workers: spawn/exit/kill, the process
// table, restart, and the liveness watchdog's hung/resumed transitions.
//
// The fake launch() builds a real MessageChannel pair: the kernel gets port1
// (the "worker side") and the test gets port2 (the "app side"). That makes
// every kernel path — init delivery, syscall requests, replies, signals,
// liveness pings — exercised exactly as in production, minus the real Worker.

import { describe, expect, it, vi } from 'vitest';
import { EventBus } from './bus';
import { Kernel, type KernelOptions } from './kernel';
import { SyscallError } from './errors';
import type { AppHandle } from './app-host';
import type { AppManifest } from './syscalls';
import type { SystemService } from './services';

const SPIN: AppManifest = {
  id: 'spin',
  name: 'Spin',
  icon: '',
  description: 'burns cpu',
  keywords: [],
  permissions: [],
};

const READER: AppManifest = {
  id: 'reader',
  name: 'Reader',
  icon: '',
  description: 'reads files',
  keywords: [],
  permissions: ['fs.read', 'proc.view'],
};

/** The test-side half of a fake worker. */
interface FakeWorker {
  /** Everything the kernel sent us (init, syscall replies, pings, signals). */
  received: Array<Record<string, unknown>>;
  /** Post a message to the kernel, as the real worker would. */
  post(message: Record<string, unknown>): void;
}

interface FakeLaunch {
  (manifest: AppManifest): AppHandle;
  /** The fake worker bound to the newest (or only) process of `appId`. */
  worker(appId: string): FakeWorker;
}

function fakeLaunch(): FakeLaunch {
  const workers = new Map<string, FakeWorker>();
  const launch = ((manifest: AppManifest): AppHandle => {
    const channel = new MessageChannel();
    const received: Array<Record<string, unknown>> = [];
    const fake: FakeWorker = {
      received,
      post(message: Record<string, unknown>): void {
        channel.port2.postMessage(message);
      },
    };
    channel.port2.onmessage = (event: MessageEvent) => {
      received.push(event.data as Record<string, unknown>);
    };
    channel.port2.start();
    workers.set(manifest.id, fake);
    // A stub Worker: the kernel only ever calls terminate() on it.
    const workerStub = {
      terminated: false,
      terminate(): void {
        this.terminated = true;
      },
    };
    return { worker: workerStub as unknown as Worker, port: channel.port1 };
  }) as FakeLaunch;
  launch.worker = (appId: string): FakeWorker => {
    const fake = workers.get(appId);
    if (fake === undefined) throw new Error(`no fake worker for "${appId}"`);
    return fake;
  };
  return launch;
}

/** Messages the kernel sent the fake, of a given kind. */
function receivedOf(fake: FakeWorker, kind: string): Array<Record<string, unknown>> {
  return fake.received.filter((m) => m['kind'] === kind);
}

/**
 * MessageChannel delivery is asynchronous: a message posted on one port
 * reaches the other port's onmessage on a later event-loop turn. This waits
 * long enough for queued deliveries to land (the fake records them in
 * `received`).
 */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 15));
}

function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  const step = (): Promise<void> =>
    new Promise((resolve, reject) => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error('timed out waiting for condition'));
        return;
      }
      setTimeout(() => {
        void step().then(resolve, reject);
      }, 5);
    });
  return step();
}

function makeKernel(
  launch: FakeLaunch,
  options: Partial<KernelOptions> = {},
): { kernel: Kernel; bus: EventBus } {
  const bus = new EventBus();
  const kernel = new Kernel({
    bus,
    launch,
    liveness: { intervalMs: 60_000, timeoutMs: 30, missThreshold: 2 }, // watchdog driven manually below
    killGraceMs: 40,
    ...options,
  });
  return { kernel, bus };
}

/** Answer the most recent outstanding liveness ping from the kernel. */
function answerPing(fake: FakeWorker): void {
  const pings = receivedOf(fake, 'syscall');
  const last = pings[pings.length - 1];
  if (last === undefined) throw new Error('no ping was sent');
  fake.post({ kind: 'sysreply', id: last['id'], ok: true, value: { ok: true } });
}

describe('kernel process table', () => {
  it('spawns a process, exposes it in the table, and emits process:started', async () => {
    const launch = fakeLaunch();
    const { kernel, bus } = makeKernel(launch);
    const started: number[] = [];
    bus.subscribe('process:started', ({ pid }) => {
      started.push(pid);
    });
    const pid = kernel.spawn(SPIN);
    expect(pid).toBe(1);
    expect(kernel.snapshot()).toHaveLength(1);
    expect(kernel.snapshot()[0]?.state).toBe('running');
    expect(kernel.snapshot()[0]?.name).toBe('Spin');
    expect(started).toEqual([1]);
    // The kernel delivered the init message with our pid.
    const fake = launch.worker('spin');
    await flush();
    expect(receivedOf(fake, 'init')).toHaveLength(1);
    expect(receivedOf(fake, 'init')[0]?.['pid']).toBe(pid);
    kernel.destroy();
  });

  it('pids increase monotonically', () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    const a = kernel.spawn(SPIN);
    const b = kernel.spawn(READER);
    expect(b).toBe(a + 1);
    kernel.destroy();
  });

  it('spawning is refused after destroy', () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    kernel.spawn(SPIN);
    kernel.destroy();
    expect(() => kernel.spawn(SPIN)).toThrow(SyscallError);
  });

  it('exits a process through sys.exit, recording the exit code and the reply', async () => {
    const launch = fakeLaunch();
    const { kernel, bus } = makeKernel(launch);
    const exits: Array<{ pid: number; code?: number }> = [];
    bus.subscribe('process:exited', ({ pid, code }) => {
      const entry: { pid: number; code?: number } = { pid };
      if (code !== undefined) entry.code = code;
      exits.push(entry);
    });
    kernel.spawn(SPIN);
    const fake = launch.worker('spin');
    fake.post({ kind: 'syscall', id: 1, method: 'sys.exit', params: { code: 0 } });
    // The reply is posted before the process is reaped, so waiting on the
    // reply also bounds the reap.
    await waitFor(() => receivedOf(fake, 'sysreply').length === 1);
    await waitFor(() => exits.length === 1);
    expect(exits).toHaveLength(1);
    expect(exits[0]?.code).toBe(0);
    const reply = receivedOf(fake, 'sysreply')[0];
    expect(reply?.['ok']).toBe(true);
    expect(kernel.snapshot()[0]?.state).toBe('exited');
    kernel.destroy();
  });

  it('kills a process with SIGKILL immediately', () => {
    const launch = fakeLaunch();
    const { kernel, bus } = makeKernel(launch);
    const exits: Array<{ pid: number; error?: string }> = [];
    bus.subscribe('process:exited', ({ pid, error }) => {
      const entry: { pid: number; error?: string } = { pid };
      if (error !== undefined) entry.error = error;
      exits.push(entry);
    });
    const pid = kernel.spawn(SPIN);
    kernel.kill(pid, 'SIGKILL');
    expect(kernel.snapshot()[0]?.state).toBe('exited');
    expect(exits[0]?.error).toContain('SIGKILL');
    kernel.destroy();
  });

  it('SIGTERM gives a grace period, then kills a non-cooperative process', async () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    const pid = kernel.spawn(SPIN);
    const fake = launch.worker('spin');
    kernel.kill(pid, 'SIGTERM');
    // Still running: the grace period is on the clock...
    expect(kernel.snapshot()[0]?.state).toBe('running');
    // ...and the signal itself was delivered.
    await waitFor(() => receivedOf(fake, 'signal').length === 1);
    await waitFor(() => kernel.snapshot()[0]?.state === 'exited');
    expect(kernel.snapshot()[0]?.error).toContain('no cooperative exit');
    kernel.destroy();
  });

  it('SIGTERM lets a cooperative process exit within the grace period', async () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    const pid = kernel.spawn(SPIN);
    const fake = launch.worker('spin');
    kernel.kill(pid, 'SIGTERM');
    fake.post({ kind: 'syscall', id: 2, method: 'sys.exit', params: { code: 0 } });
    await waitFor(() => kernel.snapshot()[0]?.state === 'exited');
    expect(kernel.snapshot()[0]?.exitCode).toBe(0);
    expect(kernel.snapshot()[0]?.error).toBeUndefined();
    kernel.destroy();
  });

  it('kill on an unknown pid throws ESRCH', () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    expect(() => kernel.kill(999, 'SIGKILL')).toThrow(SyscallError);
    kernel.destroy();
  });

  it('destroy terminates every process worker', () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    kernel.spawn(SPIN);
    kernel.spawn(SPIN);
    kernel.destroy();
    // Workers are gone: a further kill finds nothing.
    expect(() => kernel.kill(1, 'SIGKILL')).toThrow(SyscallError);
  });
});

describe('launch arguments', () => {
  it('delivers spawn args to the worker on init', async () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    kernel.spawn(SPIN, { path: '/home/user/notes.txt' });
    const fake = launch.worker('spin');
    await waitFor(() => receivedOf(fake, 'init').length === 1);
    expect(receivedOf(fake, 'init')[0]?.['args']).toEqual({ path: '/home/user/notes.txt' });
    kernel.destroy();
  });

  it('omits the args key when spawning without any', async () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    kernel.spawn(SPIN);
    const fake = launch.worker('spin');
    await waitFor(() => receivedOf(fake, 'init').length === 1);
    const init = receivedOf(fake, 'init')[0] as Record<string, unknown>;
    expect(init['kind']).toBe('init');
    expect('args' in init).toBe(false);
    kernel.destroy();
  });

  it('re-delivers the original args when a process restarts', async () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    const pid = kernel.spawn(SPIN, { path: '/tmp/keep.txt' });
    kernel.kill(pid, 'SIGKILL');
    kernel.restart(pid);
    // launch.worker() binds to the newest worker: the restarted process's.
    const fake = launch.worker('spin');
    await waitFor(() => receivedOf(fake, 'init').length === 1);
    const init = receivedOf(fake, 'init')[0] as Record<string, unknown>;
    expect(init['pid']).toBe(pid);
    expect(init['args']).toEqual({ path: '/tmp/keep.txt' });
    kernel.destroy();
  });
});

describe('liveness watchdog', () => {
  it('marks a process hung after two missed pings', async () => {
    const launch = fakeLaunch();
    const { kernel, bus } = makeKernel(launch);
    const hung: number[] = [];
    bus.subscribe('process:hung', ({ pid }) => {
      hung.push(pid);
    });
    const pid = kernel.spawn(SPIN);
    const fake = launch.worker('spin');
    // Tick 1: ping sent, no reply (the fake stays silent).
    kernel.livenessTick();
    await flush();
    expect(receivedOf(fake, 'syscall')).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 40)); // outlive timeoutMs
    // Tick 2: reaps ping 1 (miss #1), sends ping 2.
    kernel.livenessTick();
    await flush();
    expect(receivedOf(fake, 'syscall')).toHaveLength(2);
    expect(kernel.snapshot()[0]?.state).toBe('running'); // one miss is not enough
    await new Promise((resolve) => setTimeout(resolve, 40));
    // Tick 3: reaps ping 2 (miss #2 = threshold) => hung.
    kernel.livenessTick();
    expect(hung).toEqual([pid]);
    expect(kernel.snapshot()[0]?.state).toBe('hung');
    kernel.destroy();
  });

  it('resumes a hung process when a late ping reply arrives', async () => {
    const launch = fakeLaunch();
    const { kernel, bus } = makeKernel(launch);
    const resumed: number[] = [];
    bus.subscribe('process:resumed', ({ pid }) => {
      resumed.push(pid);
    });
    const pid = kernel.spawn(SPIN);
    const fake = launch.worker('spin');
    kernel.livenessTick();
    await new Promise((resolve) => setTimeout(resolve, 40));
    kernel.livenessTick(); // reaps ping 1 (miss 1), sends ping 2
    await new Promise((resolve) => setTimeout(resolve, 40));
    kernel.livenessTick(); // reaps ping 2 (miss 2) => hung; a new ping is outstanding
    expect(kernel.snapshot()[0]?.state).toBe('hung');
    await flush(); // let the outstanding ping reach the fake
    answerPing(fake);
    await waitFor(() => resumed.length === 1);
    expect(resumed).toEqual([pid]);
    expect(kernel.snapshot()[0]?.state).toBe('running');
    kernel.destroy();
  });

  it('a timely ping reply resets the miss counter', async () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    const pid = kernel.spawn(SPIN);
    const fake = launch.worker('spin');
    kernel.livenessTick();
    await flush(); // let the ping reach the fake before answering it
    answerPing(fake); // answered immediately
    await new Promise((resolve) => setTimeout(resolve, 10));
    kernel.livenessTick(); // ping 1 was answered: miss counter stays 0; ping 2 goes out
    await new Promise((resolve) => setTimeout(resolve, 40));
    kernel.livenessTick(); // ping 2 unanswered: miss 1, still running
    expect(kernel.snapshot()[0]?.state).toBe('running');
    expect(kernel.snapshot()[0]?.pid).toBe(pid);
    kernel.destroy();
  });

  it('exited processes are never pinged', async () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    const pid = kernel.spawn(SPIN);
    kernel.kill(pid, 'SIGKILL');
    const before = receivedOf(launch.worker('spin'), 'syscall').length;
    kernel.livenessTick();
    kernel.livenessTick();
    await flush();
    expect(receivedOf(launch.worker('spin'), 'syscall')).toHaveLength(before);
    expect(kernel.snapshot()[0]?.state).toBe('exited');
    kernel.destroy();
  });
});

describe('restart', () => {
  it('restarts a killed process under the same pid', async () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    const pid = kernel.spawn(SPIN);
    kernel.kill(pid, 'SIGKILL');
    const restarted = kernel.restart(pid);
    expect(restarted).toBe(pid);
    expect(kernel.snapshot()).toHaveLength(1);
    expect(kernel.snapshot()[0]?.state).toBe('running');
    // The fresh worker got a new init on the same pid.
    const fake = launch.worker('spin');
    await flush();
    expect(receivedOf(fake, 'init')).toHaveLength(1);
    expect(receivedOf(fake, 'init')[0]?.['pid']).toBe(pid);
    kernel.destroy();
  });

  it('restart of a running process throws EBUSY', () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    kernel.spawn(SPIN);
    expect(() => kernel.restart(1)).toThrow(SyscallError);
    kernel.destroy();
  });

  it('restart of an unknown pid throws ESRCH', () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    expect(() => kernel.restart(999)).toThrow(SyscallError);
    kernel.destroy();
  });
});

describe('syscall dispatch through the real gateway', () => {
  it('proc.ps answers with the process table and permissions', async () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    const pid = kernel.spawn(READER);
    const fake = launch.worker('reader');
    fake.post({ kind: 'syscall', id: 1, method: 'proc.ps', params: {} });
    await waitFor(() => receivedOf(fake, 'sysreply').length === 1);
    const reply = receivedOf(fake, 'sysreply')[0];
    expect(reply?.['ok']).toBe(true);
    const value = reply?.['value'] as { processes: Array<{ pid: number; permissions: string[] }> };
    expect(value.processes).toHaveLength(1);
    expect(value.processes[0]?.pid).toBe(pid);
    expect(value.processes[0]?.permissions).toContain('fs.read');
    kernel.destroy();
  });

  it('an app without the capability gets EPERM, without the service being reached', async () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    const pid = kernel.spawn(SPIN); // permissions: []
    const fake = launch.worker('spin');
    fake.post({ kind: 'syscall', id: 1, method: 'fs.read', params: { path: '/etc/passwd' } });
    await waitFor(() => receivedOf(fake, 'sysreply').length === 1);
    const reply = receivedOf(fake, 'sysreply')[0];
    expect(reply?.['ok']).toBe(false);
    const error = reply?.['error'] as { code: string; message: string };
    expect(error.code).toBe('EPERM');
    expect(error.message).toContain('fs.read');
    // A refused call is not fatal: the process is still running.
    expect(kernel.snapshot()[0]?.state).toBe('running');
    expect(kernel.snapshot()[0]?.pid).toBe(pid);
    kernel.destroy();
  });

  it('unknown methods are rejected with EINVAL', async () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    kernel.spawn(SPIN);
    const fake = launch.worker('spin');
    fake.post({ kind: 'syscall', id: 1, method: 'fs.definitelyNot', params: {} });
    await waitFor(() => receivedOf(fake, 'sysreply').length === 1);
    const reply = receivedOf(fake, 'sysreply')[0];
    expect(reply?.['ok']).toBe(false);
    expect((reply?.['error'] as { code: string }).code).toBe('EINVAL');
    kernel.destroy();
  });

  it('proc.me answers with the caller identity', async () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    const pid = kernel.spawn(READER);
    const fake = launch.worker('reader');
    fake.post({ kind: 'syscall', id: 1, method: 'proc.me', params: {} });
    await waitFor(() => receivedOf(fake, 'sysreply').length === 1);
    const reply = receivedOf(fake, 'sysreply')[0];
    expect(reply?.['ok']).toBe(true);
    const value = reply?.['value'] as { pid: number; permissions: string[] };
    expect(value.pid).toBe(pid);
    expect(value.permissions).toContain('fs.read');
    kernel.destroy();
  });

  it('a second sys.exit after the process left posts no second reply', async () => {
    // dispatch() re-checks the state after the gateway answered: a process
    // that exited while the call was in flight is dropped, not replied to.
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    kernel.spawn(SPIN);
    const fake = launch.worker('spin');
    fake.post({ kind: 'syscall', id: 1, method: 'sys.exit', params: { code: 0 } });
    await waitFor(() => receivedOf(fake, 'sysreply').length === 1);
    await waitFor(() => kernel.snapshot()[0]?.state === 'exited');
    fake.post({ kind: 'syscall', id: 2, method: 'sys.exit', params: { code: 0 } });
    await flush();
    expect(receivedOf(fake, 'sysreply')).toHaveLength(1); // only the first exit is answered
    kernel.destroy();
  });
});

// ------------------------------------------------------- kernel lifecycle edges

describe('kernel lifecycle edges', () => {
  it('start/stop the watchdog idempotently and survive default construction', () => {
    // No liveness tuning, no services, no kill grace: every production
    // default must hold. start() twice, stop() twice, destroy: no throws.
    const launch = fakeLaunch();
    const bus = new EventBus();
    const kernel = new Kernel({ bus, launch, resolveApp: () => SPIN });
    kernel.start();
    kernel.start(); // already running: no second timer
    kernel.stop();
    kernel.stop(); // no timer: no-op
    kernel.destroy();
    kernel.destroy(); // already destroyed: no-op
  });

  it('the liveness interval fires its own ticks', async () => {
    // start() wires a real interval; a short one proves the timer callback
    // runs without anyone driving livenessTick() by hand.
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch, { liveness: { intervalMs: 5, timeoutMs: 30, missThreshold: 2 } });
    kernel.spawn(READER);
    const fake = launch.worker('reader');
    kernel.start();
    await waitFor(() => receivedOf(fake, 'syscall').length >= 1); // the first tick pings
    kernel.stop();
    kernel.destroy();
  });

  it('destroys cleanly even with workers already dead', () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    kernel.spawn(SPIN);
    kernel.destroy();
    kernel.destroy();
  });

  it('push delivers to a running process and drops unknown or exited pids', async () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    const pid = kernel.spawn(SPIN);
    const fake = launch.worker('spin');
    kernel.push(pid, 'fs', { path: '/home/user/notes.txt' });
    kernel.push(999, 'fs', { path: '/x' }); // unknown pid: dropped
    await waitFor(() => receivedOf(fake, 'push').length === 1);
    expect(receivedOf(fake, 'push')[0]?.['topic']).toBe('fs');
    kernel.kill(pid, 'SIGKILL');
    kernel.push(pid, 'fs', { path: '/x' }); // exited pid: dropped
    await flush();
    expect(receivedOf(fake, 'push')).toHaveLength(1);
    kernel.destroy();
  });

  it('kill on an exited pid throws ESRCH', () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    const pid = kernel.spawn(SPIN);
    kernel.kill(pid, 'SIGKILL');
    expect(() => kernel.kill(pid, 'SIGKILL')).toThrow(SyscallError);
    kernel.destroy();
  });

  it('drops a reply whose process died while the call was in flight', async () => {
    // The gateway parks on the service's promise; killing the process inside
    // that window must drop the reply instead of posting to a dead port.
    const launch = fakeLaunch();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowFs: SystemService = {
      handle(): Promise<unknown> {
        return gate;
      },
    };
    const { kernel } = makeKernel(launch, { services: { fs: slowFs } });
    const pid = kernel.spawn(READER);
    const fake = launch.worker('reader');
    fake.post({ kind: 'syscall', id: 1, method: 'fs.read', params: { path: '/x' } });
    await flush(); // delivered; dispatch is now parked inside the fake service
    kernel.kill(pid, 'SIGKILL'); // the record leaves the table mid-call
    release(); // the call finally resolves
    await flush();
    expect(receivedOf(fake, 'sysreply')).toHaveLength(0); // dropped at the exited check
    kernel.destroy();
  });

  it('restarts a hung process that is still inside its SIGTERM grace', async () => {
    // The grace timer only exists while the process has not been finalized;
    // a hung process is restartable, so its pending timer must be cleared.
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch, { killGraceMs: 60_000 });
    const pid = kernel.spawn(SPIN);
    kernel.livenessTick(); // ping 1 out
    await new Promise((resolve) => setTimeout(resolve, 40)); // outlive timeoutMs
    kernel.livenessTick(); // miss 1, ping 2 out
    await new Promise((resolve) => setTimeout(resolve, 40));
    kernel.livenessTick(); // miss 2 = threshold => hung; ping 3 out
    expect(kernel.snapshot()[0]?.state).toBe('hung');
    kernel.kill(pid, 'SIGTERM'); // grace timer starts; state stays hung
    kernel.restart(pid); // hung: allowed; the pending grace timer is cleared
    expect(kernel.snapshot()[0]?.state).toBe('running');
    expect(kernel.snapshot()[0]?.error).toBeUndefined();
    // The restarted incarnation answers syscalls on its fresh port again.
    const fresh = launch.worker('spin'); // rebound to the newest incarnation
    fresh.post({ kind: 'syscall', id: 1, method: 'proc.ps', params: {} });
    await waitFor(() => receivedOf(fresh, 'sysreply').length === 1);
    expect(receivedOf(fresh, 'sysreply')[0]?.['ok']).toBe(false); // SPIN lacks proc.view
    kernel.destroy();
  });

  it('restart of a running process inside its grace period is EBUSY', () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch, { killGraceMs: 60_000 });
    const pid = kernel.spawn(SPIN);
    kernel.kill(pid, 'SIGTERM'); // grace running, state still running
    expect(() => kernel.restart(pid)).toThrow(SyscallError);
    kernel.destroy();
  });
});

// ------------------------------------------------------------- liveness edges

describe('liveness tick edges', () => {
  it('skips a ping that has not expired yet', async () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    kernel.spawn(READER);
    const fake = launch.worker('reader');
    kernel.livenessTick(); // ping 1 goes out
    kernel.livenessTick(); // ping 1 not expired: reaping skips it, sending skips too
    await flush();
    expect(receivedOf(fake, 'syscall')).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 40)); // outlive timeoutMs
    kernel.livenessTick(); // now reaps miss 1 and sends ping 2
    await flush();
    expect(receivedOf(fake, 'syscall')).toHaveLength(2);
    expect(kernel.snapshot()[0]?.state).toBe('running');
    kernel.destroy();
  });

  it('ignores worker-originated messages the kernel did not expect', async () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    kernel.spawn(SPIN);
    const fake = launch.worker('spin');
    // The worker posts kinds that only travel kernel -> worker: all ignored.
    fake.post({ kind: 'ready' });
    fake.post({ kind: 'init', pid: 1 });
    fake.post({ kind: 'signal', signal: 'SIGTERM' });
    fake.post({ kind: 'push', topic: 'fs', payload: {} });
    // sysreply ids that match no outstanding ping: ignored, nothing breaks.
    fake.post({ kind: 'sysreply', id: -1, ok: true, value: { ok: true } }); // no ping outstanding
    fake.post({ kind: 'sysreply', id: 7, ok: true, value: { ok: true } }); // positive id
    fake.post({ kind: 'sysreply', id: -999, ok: true, value: { ok: true } }); // wrong ping
    await flush();
    // A later legitimate ping cycle still works: the process was not corrupted.
    kernel.livenessTick();
    await flush();
    expect(receivedOf(fake, 'syscall')).toHaveLength(1);
    expect(kernel.snapshot()[0]?.state).toBe('running');
    kernel.destroy();
  });
});

// ------------------------------------------------------------- app messages

describe('app message routing', () => {
  it('routes app messages to every listener; one broken listener starves none', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const launch = fakeLaunch();
      const { kernel } = makeKernel(launch);
      const pid = kernel.spawn(SPIN);
      const fake = launch.worker('spin');
      const seen: Array<[number, unknown]> = [];
      kernel.onAppMessage(() => {
        throw new Error('listener boom');
      });
      const unsubscribe = kernel.onAppMessage((p, payload) => {
        seen.push([p, payload]);
      });
      fake.post({ kind: 'app', payload: { type: 'render', nodes: [] } });
      await waitFor(() => seen.length === 1);
      expect(seen[0]?.[0]).toBe(pid);
      expect(seen[0]?.[1]).toEqual({ type: 'render', nodes: [] });
      expect(errors).toHaveBeenCalled(); // the broken listener was caught
      unsubscribe();
      fake.post({ kind: 'app', payload: { type: 'again' } });
      await flush();
      expect(seen).toHaveLength(1); // unsubscribed: no more deliveries
    } finally {
      errors.mockRestore();
    }
  });
});

// ------------------------------------------------------------- callAs shell

describe('callAs (shell bridge)', () => {
  const SHELL: AppManifest = {
    id: 'shell',
    name: 'Shell',
    icon: '',
    description: 'test caller',
    keywords: [],
    permissions: ['proc.view', 'proc.spawn', 'proc.control'],
  };

  it('answers proc.ps for the shell (pid 0, no process record)', async () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    const outcome = await kernel.callAs(SHELL, 1, 'proc.ps', {});
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.value).toEqual({ processes: [] });
    kernel.destroy();
  });

  it('proc.me for pid 0 is ESRCH: the shell is not a process', async () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    const outcome = await kernel.callAs(SHELL, 2, 'proc.me', {});
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('ESRCH');
      expect(outcome.error.message).toContain('gone');
    }
    kernel.destroy();
  });

  it('proc.spawn of an unknown app is EINVAL', async () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    const outcome = await kernel.callAs(SHELL, 3, 'proc.spawn', { appId: 'definitely-not-an-app' });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe('EINVAL');
    kernel.destroy();
  });

  it('proc.spawn surfaces a boot failure as EIO with the reason', async () => {
    // Default launch path: the real AppHost tries to create a Worker, which
    // does not exist under node — exactly the failure mode proc.spawn reports.
    vi.stubGlobal('Worker', class {
      constructor() {
        throw new Error('no worker support here');
      }
    });
    try {
      const bus = new EventBus();
      const kernel = new Kernel({ bus, resolveApp: (id) => (id === 'spin' ? SPIN : undefined) });
      const outcome = await kernel.callAs(SHELL, 4, 'proc.spawn', { appId: 'spin' });
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error.code).toBe('EIO');
        expect(outcome.error.message).toContain('no worker support here');
      }
      kernel.destroy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('proc.kill signals a live process, defaulting to SIGTERM', async () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    const pid = kernel.spawn(SPIN);
    const outcome = await kernel.callAs(SHELL, 2, 'proc.kill', { pid });
    expect(outcome.ok).toBe(true);
    kernel.destroy();
  });

  it('sys.exit for a pid that is gone is ESRCH', async () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    const outcome = await kernel.callAs(SHELL, 99, 'sys.exit', { code: 0 });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe('ESRCH');
    kernel.destroy();
  });

  it('sys.ping answers with a bare ok', async () => {
    const launch = fakeLaunch();
    const { kernel } = makeKernel(launch);
    const outcome = await kernel.callAs(SHELL, 2, 'sys.ping', {});
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.value).toEqual({ ok: true });
    kernel.destroy();
  });
});

// ------------------------------------------------------ default launch path

describe('default launch path (real AppHost, fake Worker)', () => {
  /** The instances the stubbed global Worker constructor produced. */
  function stubWorker(): { instances: Array<{ postMessage(...a: unknown[]): void; terminate(): void; onerror: ((event: ErrorEvent) => void) | null }> } {
    const instances: Array<{ postMessage(...a: unknown[]): void; terminate(): void; onerror: ((event: ErrorEvent) => void) | null }> = [];
    vi.stubGlobal('Worker', class {
      onerror: ((event: ErrorEvent) => void) | null = null;
      constructor() {
        instances.push(this as unknown as { postMessage(...a: unknown[]): void; terminate(): void; onerror: ((event: ErrorEvent) => void) | null });
      }
      postMessage(): void {}
      terminate(): void {}
    });
    return { instances };
  }

  it('spawns through AppHost and reports a worker crash with its error text', async () => {
    const { instances } = stubWorker();
    try {
      const bus = new EventBus();
      const exited: Array<{ pid: number; error?: string }> = [];
      bus.subscribe('process:exited', ({ pid, error }) => {
        const entry: { pid: number; error?: string } = { pid };
        if (error !== undefined) entry.error = error;
        exited.push(entry);
      });
      const kernel = new Kernel({ bus, resolveApp: (id) => (id === 'spin' ? SPIN : undefined) });
      const pid = kernel.spawn(SPIN);
      expect(instances).toHaveLength(1);
      expect(kernel.snapshot()[0]?.state).toBe('running');
      // The worker reports a crash carrying a non-Error payload: describeError
      // must fall back to String() and the record is reaped with the text.
      instances[0]?.onerror?.({ error: 'string boom', message: '' } as unknown as ErrorEvent);
      await waitFor(() => exited.length === 1);
      expect(exited[0]?.pid).toBe(pid);
      expect(exited[0]?.error).toContain('crashed: string boom');
      expect(kernel.snapshot()[0]?.state).toBe('exited');
      // A second crash report finds no live incarnation: ignored, not fatal.
      instances[0]?.onerror?.({ error: 'again', message: '' } as unknown as ErrorEvent);
      await flush();
      expect(exited).toHaveLength(1);
      kernel.destroy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a crashed worker with an ErrorEvent that carries only a message still reaps', async () => {
    const { instances } = stubWorker();
    try {
      const bus = new EventBus();
      const kernel = new Kernel({ bus, resolveApp: (id) => (id === 'spin' ? SPIN : undefined) });
      kernel.spawn(SPIN);
      instances[0]?.onerror?.({ error: null, message: 'plain message crash' } as unknown as ErrorEvent);
      await waitFor(() => kernel.snapshot()[0]?.state === 'exited');
      expect(kernel.snapshot()[0]?.error).toContain('plain message crash');
      kernel.destroy();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// ------------------------------------------------------- hostile worker edges

describe('hostile worker failures', () => {
  /** A port whose postMessage/close can be sabotaged; start is inert. */
  class HostilePort {
    readonly sent: unknown[] = [];
    onmessage: ((event: MessageEvent) => void) | null = null;
    hostile = false;
    closeFails = false;
    start(): void {}
    close(): void {
      if (this.closeFails) throw new Error('close failed');
    }
    postMessage(message: unknown): void {
      if (this.hostile) throw new Error('port died');
      this.sent.push(message);
    }
    /** Drive the kernel as if the worker had sent this message. */
    feed(data: Record<string, unknown>): void {
      this.onmessage?.({ data } as unknown as MessageEvent);
    }
  }

  function hostilePortLaunch(port: HostilePort, terminateFails = false): FakeLaunch {
    const workerStub = {
      terminate(): void {
        if (terminateFails) throw new Error('worker stuck');
      },
    };
    return (() => ({
      worker: workerStub as unknown as Worker,
      port: port as unknown as MessagePort,
    })) as unknown as FakeLaunch;
  }

  it('a reply that cannot be delivered is logged, not thrown', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const port = new HostilePort();
      const { kernel } = makeKernel(hostilePortLaunch(port));
      kernel.spawn(READER);
      expect(port.sent).toHaveLength(1); // init went out
      port.hostile = true; // replies now fail
      port.feed({ kind: 'syscall', id: 1, method: 'proc.ps', params: {} });
      await waitFor(() => errors.mock.calls.length > 0);
      expect(String(errors.mock.calls[0]?.[0])).toContain('failed to deliver syscall reply');
      // The process itself is untouched and still killable.
      kernel.kill(1, 'SIGKILL');
      expect(kernel.snapshot()[0]?.state).toBe('exited');
    } finally {
      errors.mockRestore();
    }
  });

  it('a finalize whose terminate and close both throw still reaps the process', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const port = new HostilePort();
      const bus = new EventBus();
      const exited: number[] = [];
      bus.subscribe('process:exited', ({ pid }) => {
        exited.push(pid);
      });
      const kernel = new Kernel({
        bus,
        launch: hostilePortLaunch(port, true),
        liveness: { intervalMs: 60_000, timeoutMs: 30, missThreshold: 2 },
        killGraceMs: 40,
      });
      const pid = kernel.spawn(SPIN);
      port.closeFails = true;
      kernel.kill(pid, 'SIGKILL');
      // Both cleanup steps failed, but the process left the table anyway.
      await waitFor(() => exited.length === 1);
      expect(kernel.snapshot()[0]?.state).toBe('exited');
      expect(errors).toHaveBeenCalledTimes(2); // terminate + close
    } finally {
      errors.mockRestore();
    }
  });
});