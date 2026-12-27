// Snake — the game host. The worker owns the GameState (the rules live in the
// pure, unit-tested `logic.ts`) and drives ticks on a TICK_MS timer while the
// game runs; every tick posts a frame back to the glue. The glue only renders
// and forwards input — all decision-making stays here, testable.

import { createClient } from '../../kernel/client';
import { createState, pause, start, tick, turn, TICK_MS } from './logic';
import type { GameState } from './logic';
import type { SnakeFrame, SnakeInput } from './protocol';

const client = createClient();

let state: GameState = createState();
let timer: ReturnType<typeof setInterval> | undefined;

function emit(): void {
  const frame: SnakeFrame = {
    kind: 'frame',
    snake: [...state.snake],
    food: { ...state.food },
    score: state.score,
    status: state.status,
  };
  client.post({ kind: 'app', payload: frame });
}

function stopTimer(): void {
  if (timer !== undefined) {
    clearInterval(timer);
    timer = undefined;
  }
}

function ensureTimer(): void {
  if (state.status !== 'running' || timer !== undefined) return;
  timer = setInterval(() => {
    state = tick(state);
    if (state.status !== 'running') stopTimer();
    emit();
  }, TICK_MS);
}

function onInput(payload: unknown): void {
  if (typeof payload !== 'object' || payload === null) return;
  const input = payload as Partial<SnakeInput>;
  switch (input.kind) {
    case 'start':
      state = start(state);
      ensureTimer();
      emit();
      return;
    case 'pause':
      state = pause(state);
      stopTimer();
      emit();
      return;
    case 'direction':
      if (input.direction === 'up' || input.direction === 'right' || input.direction === 'down' || input.direction === 'left') {
        state = turn(state, input.direction);
        emit();
      }
      return;
    default:
      return;
  }
}

client.configure({
  onInit(): void {
    client.markReady();
    emit();
  },
  onKernelCall(method: string): unknown {
    if (method === 'sys.ping') return { ok: true }; // stay off the hung list
    throw new Error(`snake does not handle kernel call "${method}"`);
  },
  onSignal(signal: 'SIGTERM' | 'SIGKILL'): void {
    stopTimer();
    if (signal === 'SIGTERM') {
      void client.call('sys.exit', { code: 0 }).catch(() => {
        // The worker is terminated right after; a dropped reply is expected.
      });
    }
  },
  onHost: (payload: unknown) => onInput(payload),
});