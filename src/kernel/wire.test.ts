// The wire protocol surface: workerScope() is the only place worker code
// touches globals, and it must hand back the real global scope (kernel/wire.ts).

import { describe, expect, it } from 'vitest';
import { workerScope } from './wire';

describe('workerScope', () => {
  it('returns the global scope itself', () => {
    expect(workerScope()).toBe(globalThis);
  });

  it('is stable — every call hands back the same object', () => {
    expect(workerScope()).toBe(workerScope());
  });
});
