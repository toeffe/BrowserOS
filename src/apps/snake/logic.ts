// Snake's game rules, pure and deterministic: the random number generator is
// injectable so the tests can seed it. The worker holds a GameState and drives
// ticks on a timer; the glue only renders frames.
//
// Rules: the board is GRID_SIZE x GRID_SIZE. The snake starts three cells long
// at the centre facing right. Eating food grows the snake by one and spawns a
// new food cell on an empty square. Hitting a wall or the snake's own body
// (the tail cell counts, unless the snake grows this tick) ends the game.

export type Direction = 'up' | 'right' | 'down' | 'left';
export interface Point {
  x: number;
  y: number;
}
export type GameStatus = 'idle' | 'running' | 'paused' | 'over';
/** A random source in [0, 1). */
export type Rng = () => number;

export interface GameState {
  /** Head first — index 0 is the head, the last element the tail. */
  snake: readonly Point[];
  food: Point;
  score: number;
  /** The direction the snake is currently moving in. */
  direction: Direction;
  /** The direction queued by the player, applied on the next tick. */
  pending: Direction;
  status: GameStatus;
}

export const GRID_SIZE = 18;
/** Milliseconds between ticks while running. */
export const TICK_MS = 130;

const DELTAS: Record<Direction, Point> = {
  up: { x: 0, y: -1 },
  right: { x: 1, y: 0 },
  down: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
};

const OPPOSITES: Record<Direction, Direction> = {
  up: 'down',
  down: 'up',
  left: 'right',
  right: 'left',
};

/** The direction that would reverse the snake into itself. */
export function opposite(direction: Direction): Direction {
  return OPPOSITES[direction];
}

function samePoint(a: Point, b: Point): boolean {
  return a.x === b.x && a.y === b.y;
}

function randomEmptyCell(occupied: readonly Point[], rng: Rng): Point {
  // Rejection sampling first (cheap while the board has room), then a
  // deterministic scan as the fallback so the function always terminates.
  for (let attempt = 0; attempt < 256; attempt += 1) {
    const candidate: Point = { x: Math.floor(rng() * GRID_SIZE), y: Math.floor(rng() * GRID_SIZE) };
    if (!occupied.some((point) => samePoint(point, candidate))) return candidate;
  }
  for (let y = 0; y < GRID_SIZE; y += 1) {
    for (let x = 0; x < GRID_SIZE; x += 1) {
      const candidate: Point = { x, y };
      if (!occupied.some((point) => samePoint(point, candidate))) return candidate;
    }
  }
  throw new Error('the board is full — no cell left for food');
}

/** The initial board: three cells at the centre, facing right, food placed. */
export function createState(rng: Rng = Math.random): GameState {
  const center = Math.floor(GRID_SIZE / 2);
  const snake: Point[] = [
    { x: center, y: center },
    { x: center - 1, y: center },
    { x: center - 2, y: center },
  ];
  return {
    snake,
    food: randomEmptyCell(snake, rng),
    score: 0,
    direction: 'right',
    pending: 'right',
    status: 'idle',
  };
}

/** Queue a direction; reversal (and no-ops) are refused. */
export function turn(state: GameState, direction: Direction): GameState {
  if (state.status !== 'running' && state.status !== 'paused') return state;
  if (direction === state.direction || direction === opposite(state.direction)) return state;
  return { ...state, pending: direction };
}

/**
 * Begin (or resume) the game. Starting from `over` rebuilds a fresh board,
 * so "Play again" actually plays — the dead snake would die on the next
 * tick otherwise.
 */
export function start(state: GameState, rng: Rng = Math.random): GameState {
  if (state.status === 'running') return state;
  if (state.status === 'over') return { ...createState(rng), status: 'running' };
  return { ...state, status: 'running' };
}

/** Pause a running game; anything else is a no-op. */
export function pause(state: GameState): GameState {
  if (state.status !== 'running') return state;
  return { ...state, status: 'paused' };
}

/**
 * Advance the game one tick. Returns the state unchanged unless running.
 * Wall or self collision ends the game; eating food grows the snake, scores
 * a point and places new food.
 */
export function tick(state: GameState, rng: Rng = Math.random): GameState {
  if (state.status !== 'running') return state;
  const direction = state.pending;
  const delta = DELTAS[direction];
  const head = state.snake[0] as Point;
  const next: Point = { x: head.x + delta.x, y: head.y + delta.y };
  if (next.x < 0 || next.x >= GRID_SIZE || next.y < 0 || next.y >= GRID_SIZE) {
    return { ...state, direction, pending: direction, status: 'over' };
  }
  const eats = samePoint(next, state.food);
  // The tail vacates its cell this tick unless the snake grows.
  const body = eats ? state.snake : state.snake.slice(0, -1);
  if (body.some((point) => samePoint(point, next))) {
    return { ...state, direction, pending: direction, status: 'over' };
  }
  const snake: Point[] = eats ? [next, ...state.snake] : [next, ...state.snake.slice(0, -1)];
  const food = eats ? randomEmptyCell(snake, rng) : state.food;
  return {
    snake,
    food,
    score: eats ? state.score + 1 : state.score,
    direction,
    pending: direction,
    status: 'running',
  };
}
