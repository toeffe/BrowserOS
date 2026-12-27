// The storage service: platform storage estimates for `storage.usage` and a
// full wipe for `storage.reset`. Reset clears both IndexedDB stores *and*
// tells the fs service to drop its in-memory tree, so the next access
// reloads — and, because the seed flag is gone, re-seeds — from the empty
// store. Without the fs reset the service would keep writing a tree the
// store no longer knows about.

import type { FsStore } from '../fs/store';
import type { SystemService } from '../kernel/services';
import type { StorageUsage } from '../kernel/services';

/** Quota figure shown when the platform does not report an estimate. */
const FALLBACK_QUOTA_BYTES = 64 * 1024 * 1024;

export interface StorageServiceOptions {
  store: FsStore;
  /** The fs service to invalidate on reset. Omit in unit tests. */
  invalidate?: () => void;
}

export class StorageService implements SystemService {
  private readonly store: FsStore;
  private readonly invalidate: (() => void) | undefined;

  constructor(options: StorageServiceOptions) {
    this.store = options.store;
    this.invalidate = options.invalidate;
  }

  async handle(method: string, _params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'storage.usage':
        return await this.usage();
      case 'storage.reset':
        await this.store.clearAll();
        this.invalidate?.();
        return { ok: true };
      default:
        throw new Error(`storage service does not implement "${method}"`);
    }
  }

  private async usage(): Promise<StorageUsage> {
    const estimateApi = typeof navigator !== 'undefined' ? navigator.storage?.estimate : undefined;
    if (estimateApi === undefined) {
      // No platform estimate (or no DOM at all): report the fallback quota
      // with zero usage and `reported: false` so the UI can say "unknown".
      return { usage: 0, quota: FALLBACK_QUOTA_BYTES, reported: false };
    }
    try {
      const estimate = await estimateApi.call(navigator.storage);
      return {
        usage: estimate.usage ?? 0,
        quota: estimate.quota ?? FALLBACK_QUOTA_BYTES,
        reported: true,
      };
    } catch {
      return { usage: 0, quota: FALLBACK_QUOTA_BYTES, reported: false };
    }
  }
}
