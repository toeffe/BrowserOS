// Filesystem tests: the service's policy surface (validation, errno
// vocabulary, quota, trash, watches) on top of an in-memory store, plus
// persistence across service instances and the store's remove-before-put
// ordering that makes rename-onto-existing work.

import { describe, expect, it } from 'vitest';
import { EventBus } from '../kernel/bus';
import { SyscallError } from '../kernel/errors';
import type { CallContext } from '../kernel/services';
import type { AppManifest } from '../kernel/syscalls';
import type { KernelEventMap } from '../kernel/bus';
import { FsService } from './service';
import { MemoryStore } from './store';
import { basename, dirname, normalizePath } from './paths';

const APP: AppManifest = {
  id: 'testapp',
  name: 'Test',
  icon: '',
  description: 'test manifest',
  keywords: [],
  permissions: ['fs.read', 'fs.write', 'fs.delete'],
};

function context(pid = 7): CallContext {
  return { pid, manifest: APP };
}

interface Harness {
  service: FsService;
  store: MemoryStore;
  bus: EventBus;
}

function makeHarness(options: { quotaBytes?: number } = {}): Harness {
  const store = new MemoryStore();
  const bus = new EventBus();
  const service = new FsService({ store, bus, ...(options.quotaBytes !== undefined ? { quotaBytes: options.quotaBytes } : {}) });
  return { service, store, bus };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function text(content: string): Uint8Array {
  return encoder.encode(content);
}

function decoded(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

async function call(service: FsService, method: string, params: Record<string, unknown>, caller?: CallContext): Promise<unknown> {
  return service.handle(method, params, caller ?? context());
}

/** Await a call that must fail; return its errno. */
async function failCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SyscallError) return error.code;
    throw error;
  }
  throw new Error('call unexpectedly succeeded');
}

interface ReadResult {
  data: Uint8Array;
  meta: { type: string; size: number };
}

function asRead(value: unknown): ReadResult {
  return value as ReadResult;
}

describe('path arithmetic', () => {
  it('normalizes dots, duplicate slashes and trailing slashes', () => {
    expect(normalizePath('/a/./b/../c/')).toBe('/a/c');
    expect(normalizePath('//home//user//')).toBe('/home/user');
    expect(normalizePath('/')).toBe('/');
    expect(normalizePath('/../../etc')).toBe('/etc'); // clamped at the root
  });

  it('rejects relative and empty paths', async () => {
    await expect(failCode(call(makeHarness().service, 'fs.stat', { path: 'home/user' }))).resolves.toBe('EINVAL');
    await expect(failCode(call(makeHarness().service, 'fs.stat', { path: '' }))).resolves.toBe('EINVAL');
  });

  it('computes parent and final component', () => {
    expect(dirname('/home/user/notes.txt')).toBe('/home/user');
    expect(dirname('/')).toBe('/');
    expect(basename('/home/user/notes.txt')).toBe('notes.txt');
    expect(basename('/')).toBe('');
  });
});

describe('seeding', () => {
  it('seeds the standard layout exactly once', async () => {
    const { service, store } = makeHarness();
    const welcome = asRead(await call(service, 'fs.read', { path: '/home/user/welcome.txt' }));
    expect(decoded(welcome.data)).toContain('Welcome to NovaOS');
    const issue = asRead(await call(service, 'fs.read', { path: '/etc/issue' }));
    expect(decoded(issue.data)).toContain('NovaOS');
    const home = await call(service, 'fs.stat', { path: '/home/user' });
    expect((home as { type: string }).type).toBe('dir');

    // A second service over the same store sees the seeded files but does
    // not re-seed (the flag lives in kv).
    const second = new FsService({ store });
    const again = asRead(await call(second, 'fs.read', { path: '/home/user/welcome.txt' }));
    expect(decoded(again.data)).toContain('Welcome to NovaOS');
  });
});

describe('read / write / append / stat / readdir', () => {
  it('writes a new file and reads it back', async () => {
    const { service } = makeHarness();
    await call(service, 'fs.write', { path: '/home/user/hello.txt', data: text('hello') });
    const result = asRead(await call(service, 'fs.read', { path: '/home/user/hello.txt' }));
    expect(decoded(result.data)).toBe('hello');
    expect(result.meta.type).toBe('file');
    expect(result.meta.size).toBe(5);
  });

  it('overwrites on write and appends on append', async () => {
    const { service } = makeHarness();
    await call(service, 'fs.write', { path: '/home/user/log.txt', data: text('one') });
    await call(service, 'fs.append', { path: '/home/user/log.txt', data: text('-two') });
    await call(service, 'fs.write', { path: '/home/user/log.txt', data: text('three') });
    const result = asRead(await call(service, 'fs.read', { path: '/home/user/log.txt' }));
    expect(decoded(result.data)).toBe('three');
  });

  it('append creates a missing file', async () => {
    const { service } = makeHarness();
    await call(service, 'fs.append', { path: '/home/user/fresh.txt', data: text('x') });
    expect(decoded(asRead(await call(service, 'fs.read', { path: '/home/user/fresh.txt' })).data)).toBe('x');
  });

  it('reports ENOENT for missing paths and EISDIR for directories', async () => {
    const { service } = makeHarness();
    await expect(failCode(call(service, 'fs.read', { path: '/home/user/nope.txt' }))).resolves.toBe('ENOENT');
    await expect(failCode(call(service, 'fs.write', { path: '/nowhere/x.txt', data: text('x') }))).resolves.toBe('ENOENT');
    await expect(failCode(call(service, 'fs.read', { path: '/home/user' }))).resolves.toBe('EISDIR');
  });

  it('stats directories and lists readdir entries sorted', async () => {
    const { service } = makeHarness();
    await call(service, 'fs.mkdir', { path: '/home/user/dir1' });
    const meta = await call(service, 'fs.stat', { path: '/home/user' });
    expect((meta as { type: string }).type).toBe('dir');
    const listed = await call(service, 'fs.readdir', { path: '/home/user' });
    const names = (listed as { entries: Array<{ name: string }> }).entries.map((entry) => entry.name);
    expect(names).toEqual(['dir1', 'pictures', 'welcome.txt']);
    await expect(failCode(call(service, 'fs.readdir', { path: '/home/user/welcome.txt' }))).resolves.toBe('ENOTDIR');
  });

  it('validates parameters', async () => {
    const { service } = makeHarness();
    await expect(failCode(call(service, 'fs.write', { path: '/home/user/x.txt' }))).resolves.toBe('EINVAL');
    await expect(failCode(call(service, 'fs.write', { path: '/home/user/x.txt', data: 'not-bytes' }))).resolves.toBe('EINVAL');
    await expect(failCode(call(service, 'fs.mkdir', { path: '/home/user/x', recursive: 'yes' }))).resolves.toBe('EINVAL');
  });
});

describe('mkdir / rmdir / unlink', () => {
  it('creates directories, refuses collisions without recursive', async () => {
    const { service } = makeHarness();
    await call(service, 'fs.mkdir', { path: '/home/user/projects' });
    await expect(failCode(call(service, 'fs.mkdir', { path: '/home/user/projects' }))).resolves.toBe('EEXIST');
    await call(service, 'fs.mkdir', { path: '/home/user/projects', recursive: true }); // mkdir -p on an existing dir succeeds
  });

  it('recursive mkdir creates missing ancestors and refuses to punch through files', async () => {
    const { service } = makeHarness();
    await call(service, 'fs.mkdir', { path: '/home/user/deep/a/b', recursive: true });
    expect((await call(service, 'fs.stat', { path: '/home/user/deep/a' }) as { type: string }).type).toBe('dir');
    await expect(failCode(call(service, 'fs.mkdir', { path: '/home/user/welcome.txt/inner', recursive: true }))).resolves.toBe('ENOTDIR');
  });

  it('rmdir refuses non-empty directories and works recursively', async () => {
    const { service } = makeHarness();
    await call(service, 'fs.mkdir', { path: '/home/user/projects' });
    await call(service, 'fs.write', { path: '/home/user/projects/notes.txt', data: text('x') });
    await expect(failCode(call(service, 'fs.rmdir', { path: '/home/user/projects' }))).resolves.toBe('EBUSY');
    await call(service, 'fs.rmdir', { path: '/home/user/projects', recursive: true });
    await expect(failCode(call(service, 'fs.stat', { path: '/home/user/projects' }))).resolves.toBe('ENOENT');
    await expect(failCode(call(service, 'fs.rmdir', { path: '/' }))).resolves.toBe('EINVAL');
  });

  it('unlink removes files only', async () => {
    const { service } = makeHarness();
    await call(service, 'fs.write', { path: '/home/user/gone.txt', data: text('x') });
    await call(service, 'fs.unlink', { path: '/home/user/gone.txt' });
    await expect(failCode(call(service, 'fs.stat', { path: '/home/user/gone.txt' }))).resolves.toBe('ENOENT');
    await expect(failCode(call(service, 'fs.unlink', { path: '/home/user' }))).resolves.toBe('EISDIR');
  });
});

describe('rename / copy', () => {
  it('renames a file and replaces an existing target', async () => {
    const { service } = makeHarness();
    await call(service, 'fs.write', { path: '/home/user/a.txt', data: text('A') });
    await call(service, 'fs.write', { path: '/home/user/b.txt', data: text('B') });
    await call(service, 'fs.rename', { from: '/home/user/a.txt', to: '/home/user/b.txt' });
    expect(decoded(asRead(await call(service, 'fs.read', { path: '/home/user/b.txt' })).data)).toBe('A');
    await expect(failCode(call(service, 'fs.stat', { path: '/home/user/a.txt' }))).resolves.toBe('ENOENT');
  });

  it('renames a directory and re-paths its whole subtree', async () => {
    const { service } = makeHarness();
    await call(service, 'fs.mkdir', { path: '/home/user/proj' });
    await call(service, 'fs.mkdir', { path: '/home/user/proj/src' });
    await call(service, 'fs.write', { path: '/home/user/proj/src/main.ts', data: text('code') });
    await call(service, 'fs.rename', { from: '/home/user/proj', to: '/tmp/proj' });
    expect(decoded(asRead(await call(service, 'fs.read', { path: '/tmp/proj/src/main.ts' })).data)).toBe('code');
    await expect(failCode(call(service, 'fs.stat', { path: '/home/user/proj' }))).resolves.toBe('ENOENT');
  });

  it('refuses to move a directory into its own subtree', async () => {
    const { service } = makeHarness();
    await call(service, 'fs.mkdir', { path: '/home/user/proj' });
    await call(service, 'fs.mkdir', { path: '/home/user/proj/inner' });
    await expect(failCode(call(service, 'fs.rename', { from: '/home/user/proj', to: '/home/user/proj/inner' }))).resolves.toBe('EINVAL');
  });

  it('reports ENOENT for a missing source and missing target parent', async () => {
    const { service } = makeHarness();
    await expect(failCode(call(service, 'fs.rename', { from: '/home/user/nope', to: '/tmp/x' }))).resolves.toBe('ENOENT');
    await expect(failCode(call(service, 'fs.copy', { from: '/home/user/welcome.txt', to: '/nowhere/x.txt' }))).resolves.toBe('ENOENT');
  });

  it('copies bytes and reports the count', async () => {
    const { service } = makeHarness();
    const copied = await call(service, 'fs.copy', { from: '/home/user/welcome.txt', to: '/tmp/backup.txt' });
    expect((copied as { bytes: number }).bytes).toBe(decoded(asRead(await call(service, 'fs.read', { path: '/home/user/welcome.txt' })).data).length);
    expect(decoded(asRead(await call(service, 'fs.read', { path: '/tmp/backup.txt' })).data)).toContain('Welcome to NovaOS');
    await expect(failCode(call(service, 'fs.copy', { from: '/home/user', to: '/tmp/x' }))).resolves.toBe('EISDIR');
  });
});

describe('trash', () => {
  it('moves files to /.trash with conflict-free names', async () => {
    const { service } = makeHarness();
    await call(service, 'fs.write', { path: '/home/user/notes.txt', data: text('first') });
    const first = await call(service, 'fs.trash', { path: '/home/user/notes.txt' });
    expect((first as { path: string }).path).toBe('/.trash/notes.txt');
    expect(decoded(asRead(await call(service, 'fs.read', { path: '/.trash/notes.txt' })).data)).toBe('first');
    await call(service, 'fs.write', { path: '/home/user/notes.txt', data: text('second') });
    const second = await call(service, 'fs.trash', { path: '/home/user/notes.txt' });
    expect((second as { path: string }).path).toBe('/.trash/notes.txt.1');
    await expect(failCode(call(service, 'fs.trash', { path: '/' }))).resolves.toBe('EINVAL');
  });
});

describe('watch delivery', () => {
  it('matches the exact path and ancestor directories', async () => {
    const { service, bus } = makeHarness();
    const watched = await call(service, 'fs.watch', { path: '/home/user' });
    const watchId = (watched as { watchId: number }).watchId;
    const events: KernelEventMap['fs:changed'][] = [];
    bus.subscribe('fs:changed', (event) => events.push(event));

    await call(service, 'fs.write', { path: '/home/user/new.txt', data: text('hi') });
    expect(events).toContainEqual({ path: '/home/user/new.txt', op: 'create' });
    expect(service.watchersFor('/home/user/new.txt')).toEqual([{ watchId, pid: 7 }]);
    expect(service.watchersFor('/etc/issue')).toEqual([]);
    expect(service.watchersFor('/')).toEqual([]); // a watch on /home/user does not hear about /

    await call(service, 'fs.unwatch', { watchId });
    expect(service.watchCount).toBe(0);
    await expect(failCode(call(service, 'fs.unwatch', { watchId: 999 }))).resolves.toBe('EINVAL');
    await expect(failCode(call(service, 'fs.unwatch', { watchId: '1' }))).resolves.toBe('EINVAL');
  });

  it('watches require an existing path and caller identity', async () => {
    const { service } = makeHarness();
    await expect(failCode(call(service, 'fs.watch', { path: '/home/user/nope' }))).resolves.toBe('ENOENT');
    await expect(failCode(service.handle('fs.watch', { path: '/home/user' }))).resolves.toBe('EINVAL');
  });
});

describe('quota', () => {
  it('refuses writes that would exceed the quota with ENOSPC', async () => {
    const { service } = makeHarness({ quotaBytes: 1024 });
    await call(service, 'fs.write', { path: '/home/user/small.txt', data: text('tiny') }); // fits
    await expect(failCode(call(service, 'fs.write', { path: '/home/user/big.txt', data: text('x'.repeat(2048)) }))).resolves.toBe('ENOSPC');
  });

  it('maps platform quota errors to ENOSPC', async () => {
    const { service, store } = makeHarness();
    // Prime lazy load + seeding first: the store must be healthy while the
    // service boots, then we arm the failure for the write under test.
    await call(service, 'fs.write', { path: '/home/user/prime.txt', data: text('x') });
    store.failWith = new Error('QuotaExceededError: storage full');
    await expect(failCode(call(service, 'fs.write', { path: '/home/user/x.txt', data: text('x') }))).resolves.toBe('ENOSPC');
    store.failWith = undefined;
    await call(service, 'fs.write', { path: '/home/user/x.txt', data: text('x') }); // works again once the store recovers
  });
});

describe('persistence', () => {
  it('write-through: a fresh service over the same store sees earlier changes', async () => {
    const store = new MemoryStore();
    const first = new FsService({ store });
    await call(first, 'fs.write', { path: '/home/user/persist.txt', data: text('hello') });
    await call(first, 'fs.write', { path: '/home/user/welcome.txt', data: text('edited') });
    const second = new FsService({ store });
    expect(decoded(asRead(await call(second, 'fs.read', { path: '/home/user/persist.txt' })).data)).toBe('hello');
    // The edited welcome file is NOT re-seeded: the seed flag survived.
    expect(decoded(asRead(await call(second, 'fs.read', { path: '/home/user/welcome.txt' })).data)).toBe('edited');
  });

  it('clearAll wipes both the tree and the seed flag', async () => {
    const store = new MemoryStore();
    const first = new FsService({ store });
    await call(first, 'fs.write', { path: '/home/user/persist.txt', data: text('hello') });
    await store.clearAll();
    const second = new FsService({ store });
    await expect(failCode(call(second, 'fs.stat', { path: '/home/user/persist.txt' }))).resolves.toBe('ENOENT');
    expect(decoded(asRead(await call(second, 'fs.read', { path: '/home/user/welcome.txt' })).data)).toContain('Welcome to NovaOS');
  });

  it('rename onto an existing path survives the store round trip (removes before puts)', async () => {
    const store = new MemoryStore();
    const service = new FsService({ store });
    await call(service, 'fs.write', { path: '/home/user/target.txt', data: text('old') });
    await call(service, 'fs.write', { path: '/tmp/source.txt', data: text('new') });
    await call(service, 'fs.rename', { from: '/tmp/source.txt', to: '/home/user/target.txt' });
    // Re-load from the store: the target must hold "new", not be missing.
    const reloaded = new FsService({ store });
    expect(decoded(asRead(await call(reloaded, 'fs.read', { path: '/home/user/target.txt' })).data)).toBe('new');
  });
});
