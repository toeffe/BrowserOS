// Tetris — the process-model host. The game itself is the vendored VibeTrisimo
// bundle running in a same-origin iframe on the main thread (see glue.ts);
// this worker keeps the OS process model the other apps have: liveness pings,
// cooperative exit, Task Manager visibility. It also forwards launch arguments
// that concern the iframe (an invite's lobby code) to the glue, so `ui.open`
// and the automation bridge can start a game in a specific lobby.

import { createClient } from '../../kernel/client';

const client = createClient();

client.configure({
  onInit(_pid: number, args?: Record<string, unknown>): void {
    client.markReady();
    // A lobby code in the launch args belongs to the iframe: hand it to the
    // glue, which points the frame at ?lobby=CODE (the game auto-joins on a
    // navigate-type load).
    const lobby: unknown = args === undefined ? undefined : args['lobby'];
    if (typeof lobby === 'string') {
      client.post({ kind: 'app', payload: { type: 'lobby', code: lobby } });
    }
  },
  onKernelCall(method: string): unknown {
    if (method === 'sys.ping') return { ok: true }; // stay off the hung list
    throw new Error(`tetris does not handle kernel call "${method}"`);
  },
  onSignal(signal: 'SIGTERM' | 'SIGKILL'): void {
    if (signal === 'SIGTERM') {
      void client.call('sys.exit', { code: 0 }).catch(() => {
        // The worker is terminated right after; a dropped reply is expected.
      });
    }
  },
});
