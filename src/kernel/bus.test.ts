// The typed event bus: subscribe/emit delivery, unsubscribe, and the rule
// that one broken subscriber must not break the others (kernel/bus.ts).

import { describe, expect, it, vi } from 'vitest';
import { EventBus } from './bus';

describe('EventBus', () => {
  it('delivers emitted payloads to every subscriber', () => {
    const bus = new EventBus();
    const seen: Array<{ pid: number; owner: string }> = [];
    bus.subscribe('process:started', (payload) => seen.push(payload));
    bus.subscribe('process:started', (payload) => seen.push({ ...payload, owner: `${payload.owner}2` }));
    bus.emit('process:started', { pid: 3, owner: 'files' });
    expect(seen).toEqual([
      { pid: 3, owner: 'files' },
      { pid: 3, owner: 'files2' },
    ]);
  });

  it('stops delivering after the unsubscribe function runs', () => {
    const bus = new EventBus();
    const seen: number[] = [];
    const off = bus.subscribe('process:exited', (payload) => seen.push(payload.pid));
    bus.emit('process:exited', { pid: 1, owner: 'a' });
    off();
    bus.emit('process:exited', { pid: 2, owner: 'a' });
    expect(seen).toEqual([1]);
  });

  it('does not break the other subscribers when one handler throws', () => {
    const bus = new EventBus();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const seen: number[] = [];
    bus.subscribe('fs:changed', () => {
      throw new Error('broken');
    });
    bus.subscribe('fs:changed', (payload) => seen.push(payload.path.length));
    expect(() => bus.emit('fs:changed', { path: '/home/user/a.txt', op: 'modify' })).not.toThrow();
    expect(seen).toEqual([16]);
    expect(consoleError).toHaveBeenCalledTimes(1);
    consoleError.mockRestore();
  });

  it('is a no-op when nothing subscribed', () => {
    const bus = new EventBus();
    expect(() => bus.emit('notify:posted', { title: 't', message: 'm', level: 'info' })).not.toThrow();
  });

  it('lets a handler unsubscribe during dispatch without skipping the rest', () => {
    const bus = new EventBus();
    const seen: string[] = [];
    const offSecond = bus.subscribe('process:hung', () => {
      seen.push('second');
    });
    bus.subscribe('process:hung', () => {
      seen.push('first');
      offSecond();
    });
    bus.emit('process:hung', { pid: 1, owner: 'a' });
    // The copy taken before dispatch still runs both handlers once.
    expect(seen).toEqual(['second', 'first']);
    bus.emit('process:hung', { pid: 1, owner: 'a' });
    expect(seen).toEqual(['second', 'first', 'first']);
  });
});
