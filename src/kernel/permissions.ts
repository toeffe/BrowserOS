// Permission enforcement: the kernel asks this pure function before every
// syscall. A call is allowed only if the caller's manifest declares every
// capability the method requires. `null` permission = kernel-internal method
// that every process may use (proc.me, sys.exit, sys.ping).

import type { AppManifest, Capability, PermissionSpec, SysMethod } from './syscalls';

export interface PermissionGranted {
  ok: true;
}

export interface PermissionDenied {
  ok: false;
  code: 'EPERM';
  missing: Capability[];
}

export type PermissionCheck = PermissionGranted | PermissionDenied;

function normalize(permission: PermissionSpec): Capability[] {
  if (permission === null) return [];
  if (typeof permission === 'string') return [permission];
  return [...permission];
}

export function requiredCapabilities(method: SysMethod, permission: PermissionSpec): Capability[] {
  return normalize(permission);
}

/**
 * Check whether `manifest` may invoke `method`.
 * `permission` comes from the syscall table; tests pass the same value the
 * gateway does.
 */
export function checkCall(
  manifest: AppManifest,
  method: SysMethod,
  permission: PermissionSpec,
): PermissionCheck {
  const required = normalize(permission);
  const missing = required.filter((cap) => !manifest.permissions.includes(cap));
  if (missing.length === 0) return { ok: true };
  return { ok: false, code: 'EPERM', missing };
}