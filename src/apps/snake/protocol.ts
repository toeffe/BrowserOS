// Snake wire protocol. The worker owns the GameState (from the pure, tested
// `logic.ts`) and drives ticks on a timer; the glue renders frames and turns
// keystrokes/buttons into direction, start and pause inputs.

import type { Direction, GameStatus, Point } from './logic';

/** Input pushed from the glue to the worker on the 'ui' topic. */
export type SnakeInput =
  | { kind: 'start' }
  | { kind: 'pause' }
  | { kind: 'direction'; direction: Direction };

/** One rendered board, posted from the worker to the glue. */
export interface SnakeFrame {
  kind: 'frame';
  /** Head first — index 0 is the head. */
  snake: Point[];
  food: Point;
  score: number;
  status: GameStatus;
}