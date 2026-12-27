// The fs service: policy on top of the dumb tree. It owns lazy load + seed,
// write-through persistence (every mutation is one atomic store batch),
// quota enforcement, the trash, and the watch registry that turns fs:changed
// bus events into per-process pushes. The gateway has already enforced the
// manifest permissions by the time a call reaches `handle`; this file owns
// path/param validation and the errno vocabulary.

import { SyscallError } from '../kernel/errors';
import type { CallContext, SystemService } from '../kernel/services';
import type { EventBus } from '../kernel/bus';
import type { DirEntry, FileMeta } from '../kernel/syscalls';
import type { FsChangeEvent } from '../kernel/wire';
import type { FsStore, StoredMeta, StoredNode } from './store';
import { fromArrayBuffer, toArrayBuffer } from './store';
import { FileTree, type FsNode } from './tree';
import { basename, dirname, joinPath, normalizePath, pathSegments } from './paths';

/** Fallback quota when the options do not supply one. */
const DEFAULT_QUOTA_BYTES = 16 * 1024 * 1024;
const SEEDED_FLAG = 'fs.seeded';
const TRASH_DIR = '/.trash';

const WELCOME_TEXT =
  'Welcome to NovaOS!\n\n' +
  'This file lives in the virtual file system. It is persisted in your\n' +
  'browser (IndexedDB), survives reloads, and is editable from the\n' +
  'Text Editor app or with a few commands in the Terminal.\n\n' +
  'Try:  echo hello > /home/user/hello.txt\n';
const ISSUE_TEXT = 'NovaOS 0.1.0 — a desktop operating system that runs in the browser.\n';
// Two small SVG samples for the Image Viewer, seeded into /home/user/pictures.
const LOGO_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="120" height="120">' +
  '<rect x="6" y="6" width="108" height="108" rx="18" fill="#2f6f5e"/>' +
  '<path d="M34 86V34h14v28h14V34h14v52h-14V62H34z" fill="#ffffff"/>' +
  '<circle cx="96" cy="30" r="8" fill="#e8b7a8"/>' +
  '</svg>\n';
const SHAPES_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 100" width="160" height="100">' +
  '<rect width="160" height="100" fill="#f4f2ee"/>' +
  '<circle cx="40" cy="50" r="26" fill="#2f6f5e"/>' +
  '<rect x="80" y="24" width="52" height="52" rx="10" fill="#9a6b1f"/>' +
  '<path d="M110 76l-30 0 15-26z" fill="#a63d2f"/>' +
  '</svg>\n';

const encoder = new TextEncoder();

export interface FsServiceOptions {
  store: FsStore;
  /** When present, every mutation is announced as `fs:changed`. */
  bus?: EventBus;
  /** Hard cap on total file bytes; overrides any platform estimate. */
  quotaBytes?: number;
}

/** One registered fs.watch, bound to the process that created it. */
export interface FsWatchInfo {
  watchId: number;
  pid: number;
}

function metaFor(kind: 'file' | 'dir', size: number): StoredMeta {
  return { size, mtime: Date.now(), mode: kind === 'dir' ? '755' : '644', owner: 'user' };
}

function toFileMeta(node: FsNode): FileMeta {
  return { type: node.kind, size: node.meta.size, mtime: node.meta.mtime, mode: node.meta.mode, owner: node.meta.owner };
}

function toDirEntry(node: FsNode): DirEntry {
  return { name: node.name, type: node.kind, size: node.meta.size, mtime: node.meta.mtime };
}

/** Structured-clone-safe record for the store. Directories omit `data`. */
function toStored(node: FsNode): StoredNode {
  const stored: StoredNode = { path: node.path, kind: node.kind, meta: node.meta };
  if (node.data !== undefined) stored.data = toArrayBuffer(node.data);
  return stored;
}

function isQuotaError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /quota/i.test(error.name) || /quota/i.test(error.message);
}

/** Validate and normalize a string parameter into an absolute path. */
function pathParam(params: Record<string, unknown>, key: string): string {
  const raw = params[key];
  if (typeof raw !== 'string') throw new SyscallError('EINVAL', `"${key}" must be a string path`);
  return normalizePath(raw);
}

function bytesParam(params: Record<string, unknown>, key: string): Uint8Array {
  const raw = params[key];
  if (raw instanceof Uint8Array) return raw;
  throw new SyscallError('EINVAL', `"${key}" must be a Uint8Array`);
}

function boolParam(params: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const raw = params[key];
  if (raw === undefined) return fallback;
  if (typeof raw !== 'boolean') throw new SyscallError('EINVAL', `"${key}" must be a boolean`);
  return raw;
}

function intParam(params: Record<string, unknown>, key: string): number {
  const raw = params[key];
  if (typeof raw !== 'number' || !Number.isInteger(raw)) throw new SyscallError('EINVAL', `"${key}" must be an integer`);
  return raw;
}

export class FsService implements SystemService {
  private readonly store: FsStore;
  private readonly bus: EventBus | undefined;
  private readonly quotaBytes: number;
  private tree: FileTree | undefined;
  private loading: Promise<FileTree> | undefined;
  private nextWatchId = 1;
  private readonly watches = new Map<number, { path: string; pid: number }>();

  constructor(options: FsServiceOptions) {
    this.store = options.store;
    this.bus = options.bus;
    this.quotaBytes = options.quotaBytes ?? DEFAULT_QUOTA_BYTES;
  }

  /**
   * Drop the in-memory tree, any in-flight load, and all watches. Used after
   * a full store reset (Settings' "reset everything"): the next access
   * reloads from the store, and because the seed flag was wiped with it,
   * the tree re-seeds. Watches die with their processes anyway; clearing
   * them here just avoids pushing events for dead registrations.
   */
  reset(): void {
    this.tree = undefined;
    this.loading = undefined;
    this.watches.clear();
    this.nextWatchId = 1;
  }

  // ------------------------------------------------------------ lifecycle

  private async ensureLoaded(): Promise<FileTree> {
    if (this.tree !== undefined) return this.tree;
    this.loading ??= this.load();
    try {
      return await this.loading;
    } catch (error) {
      this.loading = undefined; // allow a later retry
      throw error;
    }
  }

  private async load(): Promise<FileTree> {
    const stored = await this.store.loadAll();
    const tree = new FileTree();
    // Sort order does not matter: ensureDirChain rebuilds any missing
    // ancestor directory, so a store that holds a file without recording
    // its parents still loads.
    const sorted = [...stored].sort((a, b) => a.path.localeCompare(b.path));
    for (const node of sorted) {
      if (node.path === '/') continue; // the root is always in the tree
      const parent = this.ensureDirChain(tree, dirname(node.path));
      if (node.kind === 'dir') {
        tree.addDir(node.path, basename(node.path), parent, node.meta);
      } else {
        const bytes = node.data === undefined ? new Uint8Array(0) : fromArrayBuffer(node.data);
        tree.addFile(node.path, basename(node.path), parent, bytes, node.meta);
      }
    }
    // Seed the standard layout exactly once, ever.
    const seeded = await this.store.kvGet(SEEDED_FLAG);
    if (seeded !== true) await this.seed(tree);
    this.tree = tree;
    return tree;
  }

  private async seed(tree: FileTree): Promise<void> {
    const now = Date.now();
    const meta = (kind: 'file' | 'dir', size: number): StoredMeta => ({
      size,
      mtime: now,
      mode: kind === 'dir' ? '755' : '644',
      owner: 'user',
    });
    const home = tree.addDir('/home', 'home', tree.root, meta('dir', 0));
    const user = tree.addDir('/home/user', 'user', home, meta('dir', 0));
    const tmp = tree.addDir('/tmp', 'tmp', tree.root, meta('dir', 0));
    const etc = tree.addDir('/etc', 'etc', tree.root, meta('dir', 0));
    const issueBytes = encoder.encode(ISSUE_TEXT);
    const issue = tree.addFile('/etc/issue', 'issue', etc, issueBytes, meta('file', issueBytes.byteLength));
    const welcomeBytes = encoder.encode(WELCOME_TEXT);
    const welcome = tree.addFile(joinPath('/home/user', 'welcome.txt'), 'welcome.txt', user, welcomeBytes, meta('file', welcomeBytes.byteLength));
    const pictures = tree.addDir(joinPath('/home/user', 'pictures'), 'pictures', user, meta('dir', 0));
    const logoBytes = encoder.encode(LOGO_SVG);
    const logo = tree.addFile(joinPath('/home/user/pictures', 'nova-logo.svg'), 'nova-logo.svg', pictures, logoBytes, meta('file', logoBytes.byteLength));
    const shapesBytes = encoder.encode(SHAPES_SVG);
    const shapes = tree.addFile(joinPath('/home/user/pictures', 'shapes.svg'), 'shapes.svg', pictures, shapesBytes, meta('file', shapesBytes.byteLength));
    // Persist the whole layout, directories included, so a reload of the
    // store sees a self-describing tree.
    await this.store.batch(
      [toStored(home), toStored(user), toStored(tmp), toStored(etc), toStored(issue), toStored(welcome), toStored(pictures), toStored(logo), toStored(shapes)],
      [],
    );
    await this.store.kvSet(SEEDED_FLAG, true);
  }

  // -------------------------------------------------------- persistence

  /** Total bytes currently held by files (the quota's accounting unit). */
  private usedBytes(tree: FileTree): number {
    let total = 0;
    for (const node of tree.all()) {
      if (node.data !== undefined) total += node.data.byteLength;
    }
    return total;
  }

  private ensureRoom(tree: FileTree, additional: number): void {
    if (this.usedBytes(tree) + additional > this.quotaBytes) {
      throw new SyscallError('ENOSPC', `file would exceed the ${String(this.quotaBytes)} byte storage quota`);
    }
  }

  private async persist(puts: readonly StoredNode[], removes: readonly string[]): Promise<void> {
    try {
      await this.store.batch(puts, removes);
    } catch (error) {
      if (isQuotaError(error)) throw new SyscallError('ENOSPC', 'storage quota exceeded');
      throw SyscallError.from(error);
    }
  }

  private emit(op: FsChangeEvent['op'], path: string): void {
    this.bus?.emit('fs:changed', { path, op });
  }

  // ----------------------------------------------------------- dispatch

  async handle(method: string, params: Record<string, unknown>, context?: CallContext): Promise<unknown> {
    const tree = await this.ensureLoaded();
    switch (method) {
      case 'fs.read':
        return this.readFile(tree, pathParam(params, 'path'));
      case 'fs.write':
        return await this.writeFile(tree, pathParam(params, 'path'), bytesParam(params, 'data'), 'replace');
      case 'fs.append':
        return await this.writeFile(tree, pathParam(params, 'path'), bytesParam(params, 'data'), 'append');
      case 'fs.stat':
        return this.stat(tree, pathParam(params, 'path'));
      case 'fs.readdir':
        return this.readdir(tree, pathParam(params, 'path'));
      case 'fs.mkdir':
        return await this.mkdir(tree, pathParam(params, 'path'), boolParam(params, 'recursive', false));
      case 'fs.rmdir':
        return await this.rmdir(tree, pathParam(params, 'path'), boolParam(params, 'recursive', false));
      case 'fs.unlink':
        return await this.unlink(tree, pathParam(params, 'path'));
      case 'fs.rename':
        return await this.rename(tree, pathParam(params, 'from'), pathParam(params, 'to'));
      case 'fs.copy':
        return await this.copy(tree, pathParam(params, 'from'), pathParam(params, 'to'));
      case 'fs.trash':
        return await this.trash(tree, pathParam(params, 'path'));
      case 'fs.watch':
        return this.watch(tree, pathParam(params, 'path'), context);
      case 'fs.unwatch':
        return this.unwatch(intParam(params, 'watchId'));
      default:
        throw new SyscallError('ENOSYS', `fs service does not implement "${method}"`);
    }
  }

  // ------------------------------------------------------- reading paths

  private requireFile(tree: FileTree, path: string): FsNode {
    const node = tree.get(path);
    if (node === undefined) throw new SyscallError('ENOENT', `no such file or directory: "${path}"`);
    if (node.kind !== 'file') throw new SyscallError('EISDIR', `"${path}" is a directory`);
    return node;
  }

  private requireDir(tree: FileTree, path: string): FsNode {
    const node = tree.get(path);
    if (node === undefined) throw new SyscallError('ENOENT', `no such file or directory: "${path}"`);
    if (node.kind !== 'dir') throw new SyscallError('ENOTDIR', `"${path}" is not a directory`);
    return node;
  }

  /** Resolve the parent directory a new entry must live under. */
  private requireParentDir(tree: FileTree, path: string): FsNode {
    const parentPath = dirname(path);
    const parent = tree.get(parentPath);
    if (parent === undefined) throw new SyscallError('ENOENT', `parent directory "${parentPath}" does not exist`);
    if (parent.kind !== 'dir') throw new SyscallError('ENOTDIR', `"${parentPath}" is not a directory`);
    return parent;
  }

  /**
   * The directory at `path`, creating any missing ancestors along the way.
   * Used while rebuilding the tree from the store: the store may hold a
   * file without recording its parent directories, and the tree reconstructs
   * them rather than refusing to load.
   */
  private ensureDirChain(tree: FileTree, path: string): FsNode {
    const existing = tree.get(path);
    if (existing !== undefined) {
      if (existing.kind !== 'dir') throw new SyscallError('ENOTDIR', `persisted path "${path}" collides with a file in the store`);
      return existing;
    }
    const parent = this.ensureDirChain(tree, dirname(path));
    return tree.addDir(path, basename(path), parent, { size: 0, mtime: 0, mode: '755', owner: 'user' });
  }

  private readFile(tree: FileTree, path: string): { data: Uint8Array; meta: FileMeta } {
    const node = this.requireFile(tree, path);
    const data = node.data ?? new Uint8Array(0);
    return { data, meta: toFileMeta(node) };
  }

  private stat(tree: FileTree, path: string): FileMeta {
    const node = tree.get(path);
    if (node === undefined) throw new SyscallError('ENOENT', `no such file or directory: "${path}"`);
    return toFileMeta(node);
  }

  private readdir(tree: FileTree, path: string): { entries: DirEntry[] } {
    const node = this.requireDir(tree, path);
    return { entries: tree.readdir(node).map(toDirEntry) };
  }

  // ------------------------------------------------------ writing paths

  private async writeFile(tree: FileTree, path: string, data: Uint8Array, mode: 'replace' | 'append'): Promise<{ ok: boolean }> {
    const parent = this.requireParentDir(tree, path);
    const existing = tree.get(path);
    if (existing !== undefined && existing.kind === 'dir') throw new SyscallError('EISDIR', `"${path}" is a directory`);
    const merged = mode === 'append' && existing !== undefined
      ? concatBytes(existing.data ?? new Uint8Array(0), data)
      : data;
    this.ensureRoom(tree, merged.byteLength - (existing?.data?.byteLength ?? 0));
    const now = Date.now();
    if (existing === undefined) {
      const node = tree.addFile(path, basename(path), parent, merged, { size: merged.byteLength, mtime: now, mode: '644', owner: 'user' });
      await this.persist([toStored(node)], []);
      this.emit('create', path);
    } else {
      existing.data = merged;
      existing.meta = { ...existing.meta, size: merged.byteLength, mtime: now };
      await this.persist([toStored(existing)], []);
      this.emit('modify', path);
    }
    return { ok: true };
  }

  private async mkdir(tree: FileTree, path: string, recursive: boolean): Promise<{ ok: boolean }> {
    const existing = tree.get(path);
    if (existing !== undefined) {
      if (existing.kind === 'dir' && recursive) return { ok: true }; // mkdir -p succeeds
      throw new SyscallError('EEXIST', `"${path}" already exists`);
    }
    const segments = pathSegments(path);
    if (!recursive) {
      const parent = this.requireParentDir(tree, path);
      const node = tree.addDir(path, segments[segments.length - 1] ?? '', parent, metaFor('dir', 0));
      await this.persist([toStored(node)], []);
      this.emit('create', path);
      return { ok: true };
    }
    // Recursive: create every missing ancestor, refusing to punch through files.
    const created: FsNode[] = [];
    let cursor: FsNode = tree.root;
    let prefix = '/';
    for (const segment of segments) {
      prefix = joinPath(prefix, segment);
      const child = cursor.children.get(segment);
      if (child !== undefined) {
        if (child.kind !== 'dir') throw new SyscallError('ENOTDIR', `"${prefix}" is not a directory`);
        cursor = child;
        continue;
      }
      const node = tree.addDir(prefix, segment, cursor, metaFor('dir', 0));
      created.push(node);
      cursor = node;
    }
    await this.persist(created.map(toStored), []);
    this.emit('create', path);
    return { ok: true };
  }

  private async rmdir(tree: FileTree, path: string, recursive: boolean): Promise<{ ok: boolean }> {
    if (path === '/') throw new SyscallError('EINVAL', 'the root directory cannot be removed');
    const node = this.requireDir(tree, path);
    const members = tree.subtree(node);
    if (!recursive && node.children.size > 0) {
      throw new SyscallError('EBUSY', `directory "${path}" is not empty (pass recursive: true)`);
    }
    for (const member of members) tree.detach(member);
    await this.persist([], members.map((member) => member.path));
    this.emit('delete', path);
    return { ok: true };
  }

  private async unlink(tree: FileTree, path: string): Promise<{ ok: boolean }> {
    if (path === '/') throw new SyscallError('EINVAL', 'the root cannot be unlinked');
    const node = this.requireFile(tree, path);
    tree.detach(node);
    await this.persist([], [node.path]);
    this.emit('delete', path);
    return { ok: true };
  }

  private async rename(tree: FileTree, from: string, to: string): Promise<{ ok: boolean }> {
    if (from === '/') throw new SyscallError('EINVAL', 'the root directory cannot be moved');
    const node = tree.get(from);
    if (node === undefined) throw new SyscallError('ENOENT', `no such file or directory: "${from}"`);
    if (from === to) return { ok: true }; // POSIX: renaming onto itself is a no-op
    // A path prefix check, not a tree walk: it also catches destinations
    // inside the subtree whose intermediate directories do not exist yet.
    if (to.startsWith(`${from}/`)) throw new SyscallError('EINVAL', `cannot move "${from}" into its own subtree`);
    const destParent = this.requireParentDir(tree, to);
    const existing = tree.get(to);
    if (existing !== undefined) {
      if (existing.kind === 'dir' && existing.children.size > 0) {
        throw new SyscallError('EBUSY', `rename target "${to}" is a non-empty directory`);
      }
      tree.detach(existing);
    }
    const affected = tree.subtree(node);
    const newPath = joinPath(dirname(to), basename(to));
    const newName = basename(to);
    // Remove the old paths first; the store applies removes before puts, and
    // the target path may coincide with one of the new ones.
    const removes = [...affected.map((member) => member.path)];
    if (existing !== undefined) removes.push(existing.path);
    tree.repath(node, newPath, newName, destParent);
    await this.persist(affected.map(toStored), removes);
    for (const member of affected) this.emit('move', member.path);
    return { ok: true };
  }

  private async copy(tree: FileTree, from: string, to: string): Promise<{ bytes: number }> {
    const node = this.requireFile(tree, from);
    const destParent = this.requireParentDir(tree, to);
    const existing = tree.get(to);
    if (existing !== undefined && existing.kind === 'dir') throw new SyscallError('EISDIR', `"${to}" is a directory`);
    const source = node.data ?? new Uint8Array(0);
    this.ensureRoom(tree, source.byteLength - (existing?.data?.byteLength ?? 0));
    const bytes = new Uint8Array(source); // an independent copy, never a view
    const now = Date.now();
    const meta: StoredMeta = { size: bytes.byteLength, mtime: now, mode: '644', owner: 'user' };
    if (existing === undefined) {
      const created = tree.addFile(to, basename(to), destParent, bytes, meta);
      await this.persist([toStored(created)], []);
      this.emit('create', to);
    } else {
      existing.data = bytes;
      existing.meta = { ...existing.meta, size: bytes.byteLength, mtime: now };
      await this.persist([toStored(existing)], []);
      this.emit('modify', to);
    }
    return { bytes: source.byteLength };
  }

  private async trash(tree: FileTree, path: string): Promise<{ path: string }> {
    if (path === '/') throw new SyscallError('EINVAL', 'the root cannot be trashed');
    const node = tree.get(path);
    if (node === undefined) throw new SyscallError('ENOENT', `no such file or directory: "${path}"`);
    // The trash itself is a real directory; create it lazily.
    let trashParent = tree.get(TRASH_DIR);
    if (trashParent === undefined) {
      const created = tree.addDir(TRASH_DIR, '.trash', tree.root, metaFor('dir', 0));
      await this.persist([toStored(created)], []);
      trashParent = tree.get(TRASH_DIR);
    }
    if (trashParent === undefined || trashParent.kind !== 'dir') {
      throw new SyscallError('EIO', 'the trash directory could not be resolved');
    }
    // Conflict-free target name: name, name.1, name.2, ...
    let target = joinPath(TRASH_DIR, basename(path));
    let suffix = 1;
    while (tree.exists(target)) {
      target = joinPath(TRASH_DIR, `${basename(path)}.${String(suffix)}`);
      suffix += 1;
    }
    const affected = tree.subtree(node);
    const removes = affected.map((member) => member.path);
    tree.repath(node, target, basename(path), trashParent);
    await this.persist(affected.map(toStored), removes);
    this.emit('delete', path);
    return { path: target };
  }

  // ----------------------------------------------------------- watching

  private watch(tree: FileTree, path: string, context?: CallContext): { watchId: number } {
    if (context === undefined) {
      throw new SyscallError('EINVAL', 'fs.watch requires caller identity (no pid was supplied)');
    }
    const node = tree.get(path);
    if (node === undefined) throw new SyscallError('ENOENT', `no such file or directory: "${path}"`);
    const watchId = this.nextWatchId;
    this.nextWatchId += 1;
    this.watches.set(watchId, { path, pid: context.pid });
    return { watchId };
  }

  private unwatch(watchId: number): { ok: boolean } {
    const entry = this.watches.get(watchId);
    if (entry === undefined) throw new SyscallError('EINVAL', `no such watch: ${String(watchId)}`);
    this.watches.delete(watchId);
    return { ok: true };
  }

  /**
   * Every watch that should hear about a change at `changedPath`: the watch
   * on the exact path, plus every watch on an ancestor directory (a watcher
   * on /home/user hears about /home/user/notes.txt). The boot wiring turns
   * this into kernel pushes to exactly those pids.
   */
  watchersFor(changedPath: string): FsWatchInfo[] {
    const out: FsWatchInfo[] = [];
    for (const [watchId, entry] of this.watches) {
      if (changedPath === entry.path || changedPath.startsWith(`${entry.path}/`)) {
        out.push({ watchId, pid: entry.pid });
      }
    }
    return out;
  }

  /** Number of live watches (debugging/tests). */
  get watchCount(): number {
    return this.watches.size;
  }
}

/** Concatenate two byte arrays into a new one. */
function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}
