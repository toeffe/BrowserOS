// Unit tests for the syscall error vocabulary (src/kernel/errors.ts). The
// codes mirror the familiar errno set; SyscallError.from() is the single
// place a thrown value becomes one, so every input shape gets a test.

import { describe, expect, it } from 'vitest';
import { SyscallError } from './errors';

describe('SyscallError', () => {
  it('carries its code, message and name', () => {
    const error = new SyscallError('ENOENT', 'no such file');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('SyscallError');
    expect(error.code).toBe('ENOENT');
    expect(error.message).toBe('no such file');
  });

  it('from() passes a SyscallError through untouched', () => {
    const error = new SyscallError('EBUSY', 'busy');
    expect(SyscallError.from(error)).toBe(error);
  });

  it('from() wraps a plain Error as EIO with its message', () => {
    const wrapped = SyscallError.from(new Error('disk on fire'));
    expect(wrapped.code).toBe('EIO');
    expect(wrapped.message).toBe('disk on fire');
  });

  it('from() wraps a non-Error as EIO with its string form', () => {
    const wrapped = SyscallError.from('just a string');
    expect(wrapped.code).toBe('EIO');
    expect(wrapped.message).toBe('just a string');
  });
});
