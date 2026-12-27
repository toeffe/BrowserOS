// The app registry: every installable app has a manifest here, and worker
// URLs are resolved here too. The `new Worker(new URL(...))` calls must stay
// in this exact literal shape — Vite statically scans for them to bundle
// each worker as its own chunk (dev and production builds alike).

import type { AppManifest } from '../kernel/syscalls';

export const SPIN_MANIFEST: AppManifest = {
  id: 'spin',
  name: 'Spin',
  icon:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">' +
    '<path d="M12 3a9 9 0 1 1-9 9"/>' +
    '<path d="M12 7a5 5 0 1 1-5 5"/>' +
    '</svg>',
  description: 'A CPU-bound process used to demonstrate hang detection and forced termination.',
  keywords: ['cpu', 'burn', 'hang', 'demo', 'stress'],
  permissions: [],
};

const MANIFESTS: Record<string, AppManifest> = {
  spin: SPIN_MANIFEST,
};

export function getManifest(appId: string): AppManifest | undefined {
  return Object.hasOwn(MANIFESTS, appId) ? MANIFESTS[appId] : undefined;
}

export function listManifests(): AppManifest[] {
  return Object.values(MANIFESTS);
}

/**
 * Start the worker module for an app. Only ever called with an id that has a
 * manifest here, so the default branch is defensive, not a normal path.
 */
export function createAppWorker(appId: string): Worker {
  switch (appId) {
    case 'spin':
      return new Worker(new URL('./spin/index.ts', import.meta.url), { type: 'module' });
    default:
      throw new Error(`no worker module is registered for app "${appId}"`);
  }
}
