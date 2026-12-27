// Error codes used across the syscall boundary. They mirror the familiar
// errno vocabulary so apps can reason about failures the same way they would
// on a real OS.

export type ErrorCode =
  | 'EPERM' // not permitted (manifest lacks the capability)
  | 'ENOENT' // no such file or directory
  | 'EEXIST' // file already exists
  | 'ENOTDIR' // path component is not a directory
  | 'EISDIR' // path is a directory
  | 'ENOSPC' // no space left on device (quota)
  | 'EINVAL' // invalid argument
  | 'EIO' // input/output error
  | 'ENOSYS' // service not implemented
  | 'ESRCH' // no such process
  | 'EBUSY'; // resource busy

export interface SyscallFailure {
  code: ErrorCode;
  message: string;
}

export class SyscallError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'SyscallError';
    this.code = code;
  }

  static from(error: unknown): SyscallError {
    if (error instanceof SyscallError) return error;
    const message = error instanceof Error ? error.message : String(error);
    return new SyscallError('EIO', message);
  }
}