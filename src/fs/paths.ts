// POSIX-style path arithmetic for the VFS. Everything that crosses the
// syscall boundary is an absolute, normalized path: the shell (phase 4)
// resolves relative paths against the process cwd before calling, and the
// kernel collapses "." / ".." segments here so the tree never sees them.

import { SyscallError } from '../kernel/errors';

/** True for paths that start with "/". */
export function isAbsolute(path: string): boolean {
  return path.startsWith('/');
}

/**
 * Normalize an absolute POSIX path: collapse "." and ".." segments, drop
 * duplicate slashes and any trailing slash. ".." above the root clamps to
 * "/" (chroot-style, there is no parent of "/"). Relative paths, the empty
 * string and non-strings are EINVAL — callers resolve those against a cwd
 * first.
 */
export function normalizePath(input: string): string {
  if (typeof input !== 'string' || input.length === 0) {
    throw new SyscallError('EINVAL', 'path must be a non-empty string');
  }
  if (!isAbsolute(input)) {
    throw new SyscallError('EINVAL', `path "${input}" is not absolute — resolve it against a cwd first`);
  }
  const segments: string[] = [];
  for (const part of input.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      segments.pop(); // pop on an empty array stays empty: clamped to root
      continue;
    }
    segments.push(part);
  }
  return segments.length === 0 ? '/' : `/${segments.join('/')}`;
}

/**
 * The segments of an absolute path. "/" has none; "/home/user" has two.
 * Input must already be normalized (or normalize it first).
 */
export function pathSegments(path: string): string[] {
  const normalized = normalizePath(path);
  return normalized === '/' ? [] : normalized.slice(1).split('/');
}

/** The parent directory of an absolute path; "/" has itself as parent. */
export function dirname(path: string): string {
  const normalized = normalizePath(path);
  const lastSlash = normalized.lastIndexOf('/');
  if (lastSlash <= 0) return '/';
  return normalized.slice(0, lastSlash);
}

/** The final component of an absolute path; "" for the root. */
export function basename(path: string): string {
  const normalized = normalizePath(path);
  if (normalized === '/') return '';
  return normalized.slice(normalized.lastIndexOf('/') + 1);
}

/** Join a parent directory and a child name into a normalized absolute path. */
export function joinPath(parent: string, name: string): string {
  const normalizedParent = normalizePath(parent);
  const prefix = normalizedParent === '/' ? '' : normalizedParent;
  return normalizePath(`${prefix}/${name}`);
}
