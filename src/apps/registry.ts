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

export const TERMINAL_MANIFEST: AppManifest = {
  id: 'terminal',
  name: 'Terminal',
  icon:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="2" y="3" width="20" height="18" rx="2"/>' +
    '<path d="M7 9l4 4-4 4"/>' +
    '<path d="M13 17h4"/>' +
    '</svg>',
  description:
    'A shell with pipes, redirection, variables, history and tab completion. ' +
    'Runs commands in its own worker; file access goes through the kernel.',
  keywords: ['shell', 'terminal', 'console', 'sh', 'cli', 'command'],
  permissions: ['fs.read', 'fs.write', 'fs.delete', 'proc.view', 'proc.control', 'proc.spawn'],
};

const MANIFESTS: Record<string, AppManifest> = {
  spin: SPIN_MANIFEST,
  terminal: TERMINAL_MANIFEST,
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
    case 'terminal':
      return new Worker(new URL('./terminal/index.ts', import.meta.url), { type: 'module' });
    default:
      throw new Error(`no worker module is registered for app "${appId}"`);
  }
}
