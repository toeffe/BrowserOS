// The confirmation gate (plan §4.3): one pending question at a time, resolved
// by approve/reject, cancelled by any other input, expired after 30 s, and
// superseded when a new question arrives.

import { describe, expect, it, vi } from 'vitest';
import { CONFIRM_TIMEOUT_MS, createConfirmGate } from './confirm';
import type { ConfirmGate, ConfirmRequest } from './confirm';

interface Harness {
  gate: ConfirmGate;
  presented: ConfirmRequest[];
  dismissCount(): number;
}

function makeGate(options: { timeoutMs?: number } = {}): Harness {
  const presented: ConfirmRequest[] = [];
  let dismisses = 0;
  const gate = createConfirmGate({
    present: (request) => {
      presented.push(request);
    },
    dismiss: () => {
      dismisses += 1;
    },
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  return { gate, presented, dismissCount: () => dismisses };
}

describe('createConfirmGate', () => {
  it('presents the request and resolves true on approve', async () => {
    const { gate, presented } = makeGate();
    const promise = gate.ask({ action: 'Move /home/user/a.txt to /home/user/b.txt' });
    expect(gate.pending()).toBe(true);
    expect(presented).toEqual([{ action: 'Move /home/user/a.txt to /home/user/b.txt' }]);
    gate.approve();
    await expect(promise).resolves.toBe(true);
    expect(gate.pending()).toBe(false);
  });

  it('resolves false on reject and dismisses the panel', async () => {
    const { gate, dismissCount } = makeGate();
    const promise = gate.ask({ action: 'Trash something' });
    gate.reject();
    await expect(promise).resolves.toBe(false);
    expect(dismissCount()).toBe(1);
  });

  it('expires after the timeout without an answer', async () => {
    vi.useFakeTimers();
    try {
      const { gate } = makeGate();
      const promise = gate.ask({ action: 'Kill the terminal' });
      expect(gate.pending()).toBe(true);
      vi.advanceTimersByTime(CONFIRM_TIMEOUT_MS - 1);
      expect(gate.pending()).toBe(true);
      vi.advanceTimersByTime(1);
      await expect(promise).resolves.toBe(false);
      expect(gate.pending()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('honours a custom timeout', async () => {
    vi.useFakeTimers();
    try {
      const { gate } = makeGate({ timeoutMs: 5000 });
      const promise = gate.ask({ action: 'x' });
      vi.advanceTimersByTime(5000);
      await expect(promise).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancelAll declines the pending question (any other input cancels)', async () => {
    const { gate } = makeGate();
    const promise = gate.ask({ action: 'Overwrite /home/user/notes.txt' });
    gate.cancelAll();
    await expect(promise).resolves.toBe(false);
    expect(gate.pending()).toBe(false);
    // A second cancelAll with nothing pending is a no-op.
    gate.cancelAll();
  });

  it('a new question supersedes the pending one', async () => {
    const { gate, presented } = makeGate();
    const first = gate.ask({ action: 'first' });
    const second = gate.ask({ action: 'second' });
    await expect(first).resolves.toBe(false);
    expect(gate.pending()).toBe(true);
    expect(presented).toEqual([{ action: 'first' }, { action: 'second' }]);
    gate.approve();
    await expect(second).resolves.toBe(true);
  });

  it('approve and reject with nothing pending are no-ops', () => {
    const { gate } = makeGate();
    expect(() => {
      gate.approve();
      gate.reject();
    }).not.toThrow();
    expect(gate.pending()).toBe(false);
  });

  it('carries the warning line through to the panel', async () => {
    const { gate, presented } = makeGate();
    const promise = gate.ask({ action: 'Write /home/user/x.txt', warning: 'unsaved changes' });
    expect(presented[0]?.warning).toBe('unsaved changes');
    gate.approve();
    await promise;
  });
});
