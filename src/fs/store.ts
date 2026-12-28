// Persistence for the VFS. The fs service talks to an `FsStore`; tests inject
// MemoryStore (or a failing variant to exercise ENOSPC), production uses
// IndexedDbStore on the "novaos" database. Every mutation the service makes
// is write-through: the tree in memory and the store on disk never diverge
// except across a crash mid-transaction, and batches make each mutation
// atomic.

export interface StoredMeta {
  size: number;
  /** Epoch milliseconds of last modification. */
  mtime: number;
  /** Cosmetic mode string, e.g. "644" or "755". */
  mode: string;
  owner: string;
}

export interface StoredNode {
  /** Absolute, normalized path — the primary key. */
  path: string;
  kind: 'file' | 'dir';
  /** File contents. Directories omit this. */
  data?: ArrayBuffer;
  meta: StoredMeta;
}

export interface FsStore {
  /** Every persisted node, for loading the tree at boot. */
  loadAll(): Promise<StoredNode[]>;
  /**
   * Atomically apply puts and removes in one transaction. Removes are
   * applied first, then puts — a rename whose target already exists must
   * delete the old record before the new one lands on the same path, or
   * the put would be erased by the remove. Puts upsert by path; removes
   * delete the record at that path (a missing record is not an error).
   * QuotaExceededError from the platform propagates to the caller, which
   * maps it to ENOSPC.
   */
  batch(puts: readonly StoredNode[], removes: readonly string[]): Promise<void>;
  kvGet(key: string): Promise<unknown>;
  kvSet(key: string, value: unknown): Promise<void>;
  kvDelete(key: string): Promise<void>;
  /** Wipe the fs and kv stores (settings' "reset everything"). */
  clearAll(): Promise<void>;
}

/** Copy a Uint8Array into a standalone ArrayBuffer (structured-clone safe). */
export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

/** Wrap an ArrayBuffer as a Uint8Array view (no copy). */
export function fromArrayBuffer(buffer: ArrayBuffer): Uint8Array {
  return new Uint8Array(buffer);
}

/**
 * In-memory FsStore: a Map per store. Used by unit tests and by any
 * environment without IndexedDB. `failWith` makes batch() reject before
 * applying anything, so tests can verify the ENOSPC error path.
 */
export class MemoryStore implements FsStore {
  private readonly nodes = new Map<string, StoredNode>();
  private readonly kv = new Map<string, unknown>();
  /** When set, batch() throws this error instead of applying the changes. */
  failWith: Error | undefined;

  async loadAll(): Promise<StoredNode[]> {
    return [...this.nodes.values()];
  }

  async batch(puts: readonly StoredNode[], removes: readonly string[]): Promise<void> {
    if (this.failWith !== undefined) throw this.failWith;
    // Removes before puts: a rename onto an existing path must clear the
    // old record first, or the put would be erased by the remove.
    for (const path of removes) this.nodes.delete(path);
    for (const node of puts) this.nodes.set(node.path, node);
  }

  async kvGet(key: string): Promise<unknown> {
    return this.kv.get(key) ?? null;
  }

  async kvSet(key: string, value: unknown): Promise<void> {
    this.kv.set(key, value);
  }

  async kvDelete(key: string): Promise<void> {
    this.kv.delete(key);
  }

  async clearAll(): Promise<void> {
    this.nodes.clear();
    this.kv.clear();
  }
}

const DB_NAME = 'novaos';
const DB_VERSION = 1;
const FS_STORE = 'fs';
const KV_STORE = 'kv';

/**
 * IndexedDB-backed FsStore. Hand-rolled promise wrappers (no idb dependency);
 * each operation is one transaction, so batch() is atomic and
 * QuotaExceededError surfaces through the transaction's abort.
 */
export class IndexedDbStore implements FsStore {
  private readonly dbName: string;
  private db: IDBDatabase | undefined;
  private opening: Promise<IDBDatabase> | undefined;

  constructor(dbName: string = DB_NAME) {
    this.dbName = dbName;
  }

  private async ensureOpen(): Promise<IDBDatabase> {
    if (this.db !== undefined) return this.db;
    this.opening ??= this.openNow();
    try {
      const db = await this.opening;
      this.db = db;
      return db;
    } catch (error) {
      this.opening = undefined; // allow a later retry
      throw error;
    }
  }

  private openNow(): Promise<IDBDatabase> {
    return new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(this.dbName, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(FS_STORE)) {
          db.createObjectStore(FS_STORE, { keyPath: 'path' });
        }
        if (!db.objectStoreNames.contains(KV_STORE)) {
          db.createObjectStore(KV_STORE, { keyPath: 'key' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('failed to open IndexedDB'));
      request.onblocked = () => reject(new Error('IndexedDB open is blocked by another connection'));
    });
  }

  private async run(stores: string[], mode: IDBTransactionMode, fn: (tx: IDBTransaction) => void): Promise<void> {
    const db = await this.ensureOpen();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction error'));
      try {
        fn(tx);
      } catch (error) {
        tx.abort();
        reject(error);
      }
    });
  }

  async loadAll(): Promise<StoredNode[]> {
    const out: StoredNode[] = [];
    await this.run([FS_STORE], 'readonly', (tx) => {
      const request = tx.objectStore(FS_STORE).getAll();
      request.onsuccess = () => {
        for (const value of request.result as StoredNode[]) {
          const node: StoredNode = { path: value.path, kind: value.kind, meta: value.meta };
          if (value.data !== undefined) node.data = value.data;
          out.push(node);
        }
      };
    });
    return out;
  }

  async batch(puts: readonly StoredNode[], removes: readonly string[]): Promise<void> {
    await this.run([FS_STORE], 'readwrite', (tx) => {
      const store = tx.objectStore(FS_STORE);
      // Removes before puts, so a rename onto an existing path cannot have
      // its new record erased by the delete of the old one.
      for (const path of removes) {
        store.delete(path);
      }
      for (const node of puts) {
        store.put({ path: node.path, kind: node.kind, data: node.data, meta: node.meta });
      }
    });
  }

  async kvGet(key: string): Promise<unknown> {
    let value: unknown = null;
    await this.run([KV_STORE], 'readonly', (tx) => {
      const request = tx.objectStore(KV_STORE).get(key);
      request.onsuccess = () => {
        // Records are stored as { key, value } (keyPath "key"); callers get
        // the value itself, matching MemoryStore's contract.
        const record = request.result as { value?: unknown } | undefined;
        value = record === undefined ? null : (record.value ?? null);
      };
    });
    return value;
  }

  async kvSet(key: string, value: unknown): Promise<void> {
    await this.run([KV_STORE], 'readwrite', (tx) => {
      tx.objectStore(KV_STORE).put({ key, value });
    });
  }

  async kvDelete(key: string): Promise<void> {
    await this.run([KV_STORE], 'readwrite', (tx) => {
      tx.objectStore(KV_STORE).delete(key);
    });
  }

  async clearAll(): Promise<void> {
    await this.run([FS_STORE, KV_STORE], 'readwrite', (tx) => {
      tx.objectStore(FS_STORE).clear();
      tx.objectStore(KV_STORE).clear();
    });
  }
}
