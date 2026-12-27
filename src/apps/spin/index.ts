// Spin — a deliberately CPU-bound demo app. It answers the kernel's liveness
// ping while idle, then enters an uninterruptible burn loop. From that moment
// on the kernel can no longer reach it: the process gets marked "hung", and
// only termination (SIGKILL) or a restart can reclaim it. That is exactly
// what the Task Manager's kill/restart controls operate on.

import { createClient } from '../../kernel/client';

const client = createClient();

client.configure({
  onKernelCall(method: string): unknown {
    if (method === 'sys.ping') return { ok: true };
    throw new Error(`spin does not handle kernel call "${method}"`);
  },
});

client.markReady();

// Burn. No awaits, no exits, no signal checks — that is what "hung" is.
// The reads and writes to the typed array are observable side effects, so
// the loop can never be optimized away.
const buffer = new Uint8Array(1 << 16);
let seed = 1;
for (;;) {
  for (let i = 0; i < buffer.length; i += 1) {
    const value = buffer[i] ?? 0;
    buffer[i] = (value + seed) & 0xff;
    seed = (seed * 31 + value) & 0xff;
  }
}
