// Kernel lifecycle tests with fake workers: spawn/exit/kill, the process
// table, restart, and the liveness watchdog's hung/resumed transitions.
//
// The fake launch() builds a real MessageChannel pair: the kernel gets port1
// (the "worker side") and the test gets port2 (the "app side"). That makes
// every kernel path — init delivery, syscall requests, replies, signals,
// liveness pings — exercised exactly as in production, minus the real Worker.

import { describe, expect, it } from 'vitest';
import { EventBus } from './bus';
import { Kernel, type KernelOptions } from './kernel';
import { SyscallError } from './errors';
import type { AppHandle } from './app-host';
import type { AppManifest } from './syscalls';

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
});