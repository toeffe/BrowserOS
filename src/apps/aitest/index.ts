// AI Test — a headless harness for the ai syscalls. Its manifest is gated to
// dev/test builds in registry.ts, so the production launcher never shows it.
// It exists so the e2e suite can drive ai.load / ai.generate / ai.speak /
// ai.listen / ai.cancel through the real permission-checked gateway, and so a
// genuine process owning a mic session can be killed (docs/INTEGRATION_PLAN.md
// §3: "killing the process releases the mic").

import { createClient } from '../../kernel/client';

const client = createClient();

client.configure({
  onKernelCall(method: string): unknown {
    if (method === 'sys.ping') return { ok: true };
    throw new Error(`ai-test does not handle kernel call "${method}"`);
  },
  onInit(_pid: number, args?: Record<string, unknown>): void {
    // Launched with {listen: true} to own a microphone session — the kill
    // test then terminates this process and asserts the mic was released.
    if (args?.['listen'] === true) void client.call('ai.listen', { on: true });
  },
});

client.markReady();
