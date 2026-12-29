import { describe, it, expect } from 'vitest';
import {
  createState,
  turn,
  start,
  pause,
  tick,
  opposite,
  GRID_SIZE,
  type Direction,
  type GameState,
  type Point,
  type Rng,
} from './logic';

/** A tiny deterministic LCG so food placement is reproducible. */
function seededRng(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function at(head: Point, rest: readonly Point[], direction: Direction): GameState {
  return {
    snake: [head, ...rest],
    food: { x: 0, y: 0 },
    score: 0,
    direction,
    pending: direction,
    status: 'running',
  };
}

describe('createState', () => {
  it('builds the standard opening board', () => {
    const state = createState(seededRng(7));
    expect(state.snake).toHaveLength(3);
    expect(state.snake[0]).toEqual({ x: Math.floor(GRID_SIZE / 2), y: Math.floor(GRID_SIZE / 2) });
    expect(state.direction).toBe('right');
    expect(state.pending).toBe('right');
    expect(state.status).toBe('idle');
    expect(state.score).toBe(0);
  });

  it('places food on an empty cell inside the board', () => {
    const state = createState(seededRng(11));
    const { food } = state;
    expect(food.x).toBeGreaterThanOrEqual(0);
    expect(food.x).toBeLessThan(GRID_SIZE);
    expect(food.y).toBeGreaterThanOrEqual(0);
    expect(food.y).toBeLessThan(GRID_SIZE);
    const onSnake = state.snake.some((point) => point.x === food.x && point.y === food.y);
    expect(onSnake).toBe(false);
  });
});

describe('turn', () => {
  it('queues a legal direction', () => {
    const state = start(createState(seededRng(3)));
    const turned = turn(state, 'down');
    expect(turned.pending).toBe('down');
    expect(turned.direction).toBe('right'); // unchanged until the tick
  });

  it('refuses reversal and no-ops', () => {
    const state = start(createState(seededRng(3)));
    expect(turn(state, opposite('right')).pending).toBe('right');
    expect(turn(state, 'right').pending).toBe('right');
  });

  it('ignores input before the game starts', () => {
    const state = createState(seededRng(3));
    expect(turn(state, 'down')).toBe(state);
  });
});

describe('start / pause', () => {
  it('moves through the statuses', () => {
    const state = createState(seededRng(3));
    expect(start(state).status).toBe('running');
    expect(start(state).status).toBe('running'); // idempotent
    expect(pause(start(state)).status).toBe('paused');
    expect(pause(state).status).toBe('idle'); // pause on idle is a no-op
  });

  it('rebuilds a fresh board when starting from over (Play again)', () => {
    const dead: GameState = { ...createState(seededRng(3)), status: 'over', score: 4 };
    const restarted = start(dead, seededRng(7));
    expect(restarted.status).toBe('running');
    expect(restarted.score).toBe(0);
    expect(restarted.snake).toHaveLength(3);
    // The standard opening board: centre, facing right.
    expect(restarted.snake[0]).toEqual({ x: Math.floor(GRID_SIZE / 2), y: Math.floor(GRID_SIZE / 2) });
    expect(restarted.direction).toBe('right');
  });
});

describe('tick', () => {
  it('does nothing while idle or paused', () => {
    const idle = createState(seededRng(3));
    expect(tick(idle, seededRng(3))).toBe(idle);
    const paused = pause(start(idle));
    expect(tick(paused, seededRng(3))).toBe(paused);
  });

  it('moves the head and drops the tail', () => {
    const state = start(createState(seededRng(3)));
    const next = tick(state, seededRng(3));
    const head = next.snake[0] as Point;
    expect(head.x).toBe((state.snake[0] as Point).x + 1);
    expect(head.y).toBe((state.snake[0] as Point).y);
    expect(next.snake).toHaveLength(3);
    expect(next.status).toBe('running');
  });

  it('applies the queued direction', () => {
    const state = start(createState(seededRng(3)));
    const turned = turn(state, 'down');
    const next = tick(turned, seededRng(3));
    const head = next.snake[0] as Point;
    expect(head.y).toBe((turned.snake[0] as Point).y + 1);
    expect(next.direction).toBe('down');
  });

  it('ends the game at a wall', () => {
    // Head one cell from the east wall, moving right.
    const state = at({ x: GRID_SIZE - 1, y: 2 }, [{ x: GRID_SIZE - 2, y: 2 }], 'right');
    const next = tick(state, seededRng(3));
    expect(next.status).toBe('over');
    expect(next.snake).toEqual(state.snake); // the board freezes
  });

  it('ends the game on self collision', () => {
    // Head (3,3) moving down lands on (3,4), which sits in the middle of
    // the body — not the tail, so it does not vacate: a real bite.
    const state: GameState = {
      snake: [
        { x: 3, y: 3 },
        { x: 4, y: 3 },
        { x: 4, y: 4 },
        { x: 3, y: 4 },
        { x: 2, y: 4 },
      ],
      food: { x: 0, y: 0 },
      score: 0,
      direction: 'right',
      pending: 'down',
      status: 'running',
    };
    const next = tick(state, seededRng(3));
    expect(next.status).toBe('over');
    expect(next.snake).toEqual(state.snake);
  });

  it('lets the head move into the cell the tail is vacating', () => {
    // The classic chase: head (3,3) moves down into (3,4) while the tail
    // (2,4) leaves that row — legal, the snake survives.
    const state: GameState = {
      snake: [
        { x: 3, y: 3 },
        { x: 4, y: 3 },
        { x: 4, y: 4 },
        { x: 3, y: 4 },
      ],
      food: { x: 0, y: 0 },
      score: 0,
      direction: 'right',
      pending: 'down',
      status: 'running',
    };
    const next = tick(state, seededRng(3));
    expect(next.status).toBe('running');
    expect(next.snake[0]).toEqual({ x: 3, y: 4 });
  });

  it('grows and scores when eating food', () => {
    const base = at({ x: 3, y: 3 }, [{ x: 2, y: 3 }], 'right');
    // Put the food exactly where the head is headed.
    const state: GameState = { ...base, food: { x: 4, y: 3 } };
    const next = tick(state, seededRng(3));
    expect(next.status).toBe('running');
    expect(next.score).toBe(1);
    expect(next.snake).toHaveLength(3); // grew from 2 to 3
    expect(next.snake[0]).toEqual({ x: 4, y: 3 });
    const onSnake = next.snake.some((point) => point.x === next.food.x && point.y === next.food.y);
    expect(onSnake).toBe(false);
  });
});
