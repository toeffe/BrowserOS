// Calculator — the arithmetic engine. The worker is thin on purpose: it runs
// the pure evaluator from `eval.ts` (tokenizer + shunting-yard, unit tested)
// on whatever expression the glue pushes, and posts the formatted result or
// a human-readable refusal back. No file access, no state between calls.

import { createClient } from '../../kernel/client';
import { evaluate, formatResult } from './eval';
import type { CalcInput, CalcRender } from './protocol';

const client = createClient();

function emit(payload: CalcRender): void {
  client.post({ kind: 'app', payload });
}

function onInput(payload: unknown): void {
  if (typeof payload !== 'object' || payload === null) return;
  const input = payload as Partial<CalcInput>;
  switch (input.kind) {
    case 'evaluate':
      if (typeof input.source === 'string') {
        try {
          emit({ kind: 'render', result: formatResult(evaluate(input.source)) });
        } catch (error) {
          emit({ kind: 'render', error: error instanceof Error ? error.message : String(error) });
        }
      }
      return;
    case 'clear':
      emit({ kind: 'render' });
      return;
    default:
      return;
  }
}

client.configure({
  onInit(): void {
    client.markReady();
  },
  onKernelCall(method: string): unknown {
    if (method === 'sys.ping') return { ok: true }; // stay off the hung list
    throw new Error(`calculator does not handle kernel call "${method}"`);
  },
  onSignal(signal: 'SIGTERM' | 'SIGKILL'): void {
    if (signal === 'SIGTERM') {
      void client.call('sys.exit', { code: 0 }).catch(() => {
        // The worker is terminated right after; a dropped reply is expected.
      });
    }
  },
  onHost: (payload: unknown) => onInput(payload),
});