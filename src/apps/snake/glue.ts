// Snake UI glue (main thread). Renders the board as a grid of cells (the grid
// is decorative, so its cells are aria-hidden and the live status line carries
// the score and game state to assistive tech). Arrow keys and WASD arrive via
// keydown on the focused window element and are pushed to the worker as
// direction inputs; Start/Pause are buttons.

import type { Kernel } from '../../kernel/kernel';
import type { AppWindow } from '../../ui/window';
import { GRID_SIZE } from './logic';
import type { Direction, GameStatus, Point } from './logic';
import type { SnakeInput } from './protocol';

export interface SnakeGlueOptions {
  /** The worker's pid; input is pushed back to it. */
  pid: number;
  /** The window to render into; keydown is observed on `window.element`. */
  window: AppWindow;
  /** The kernel, used to push game input. */
  kernel: Kernel;
}

const KEY_DIRECTIONS: Record<string, Direction> = {
  ArrowUp: 'up',
  ArrowRight: 'right',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  w: 'up',
  d: 'right',
  s: 'down',
  a: 'left',
};

export class SnakeGlue {
  private readonly pid: number;
  private readonly kernel: Kernel;
  private readonly cells: HTMLElement[];
  private readonly statusLabel: HTMLElement;
  private readonly startButton: HTMLButtonElement;
  private readonly pauseButton: HTMLButtonElement;

  constructor(options: SnakeGlueOptions) {
    this.pid = options.pid;
    this.kernel = options.kernel;

    const root = document.createElement('div');
    root.className = 'nova-snake';

    const controls = document.createElement('div');
    controls.className = 'nova-snake-controls';
    this.startButton = document.createElement('button');
    this.startButton.type = 'button';
    this.startButton.className = 'nova-snake-btn';
    this.startButton.textContent = 'Start';
    this.startButton.addEventListener('click', () => this.push({ kind: 'start' }));
    this.pauseButton = document.createElement('button');
    this.pauseButton.type = 'button';
    this.pauseButton.className = 'nova-snake-btn';
    this.pauseButton.textContent = 'Pause';
    this.pauseButton.addEventListener('click', () => this.push({ kind: 'pause' }));
    controls.append(this.startButton, this.pauseButton);

    this.statusLabel = document.createElement('div');
    this.statusLabel.className = 'nova-snake-status';
    this.statusLabel.setAttribute('aria-live', 'polite');
    this.statusLabel.textContent = 'Press Start — steer with arrow keys or WASD.';

    const grid = document.createElement('div');
    grid.className = 'nova-snake-grid';
    grid.setAttribute('role', 'img');
    grid.setAttribute('aria-label', 'Snake board');
    this.cells = [];
    const total = GRID_SIZE * GRID_SIZE;
    for (let index = 0; index < total; index += 1) {
      const cell = document.createElement('div');
      cell.className = 'nova-snake-cell';
      cell.setAttribute('aria-hidden', 'true');
      this.cells.push(cell);
      grid.append(cell);
    }

    root.append(controls, this.statusLabel, grid);
    options.window.body.append(root);

    // Steering: arrows and WASD, but only while the window has focus.
    options.window.element.addEventListener('keydown', (event) => {
      const direction = KEY_DIRECTIONS[event.key] ?? KEY_DIRECTIONS[event.key.toLowerCase()];
      if (direction === undefined) return;
      event.preventDefault();
      const input: SnakeInput = { kind: 'direction', direction };
      this.kernel.push(this.pid, 'ui', input);
    });
  }

  /** AppGlue entry point: a board frame from the worker. */
  handle(payload: unknown): void {
    if (typeof payload !== 'object' || payload === null) return;
    const message = payload as { kind?: unknown; snake?: unknown; food?: unknown; score?: unknown; status?: unknown };
    if (message.kind !== 'frame') return;
    const snake = Array.isArray(message.snake) ? (message.snake as Point[]) : [];
    const food = typeof message.food === 'object' && message.food !== null ? (message.food as Point) : undefined;
    const score = typeof message.score === 'number' ? message.score : 0;
    const status = message.status === 'idle' || message.status === 'running' || message.status === 'paused' || message.status === 'over'
      ? (message.status as GameStatus)
      : 'idle';

    // Reset every cell, then paint head, body and food.
    for (const cell of this.cells) cell.className = 'nova-snake-cell';
    const head = snake[0];
    if (head !== undefined) this.mark(head, 'nova-snake-cell--head');
    for (const point of snake.slice(1)) this.mark(point, 'nova-snake-cell--body');
    if (food !== undefined) this.mark(food, 'nova-snake-cell--food');

    const suffix = status === 'over' ? ' — game over, press Start to play again' : '';
    this.statusLabel.textContent = `Score ${String(score)} · ${status}${suffix}`;
    this.startButton.disabled = status === 'running';
    this.pauseButton.disabled = status !== 'running';
  }

  private mark(point: Point, className: string): void {
    const index = point.y * GRID_SIZE + point.x;
    if (index >= 0 && index < this.cells.length) {
      const cell = this.cells[index] as HTMLElement | undefined;
      if (cell !== undefined) cell.className = `${cell.className} ${className}`;
    }
  }

  private push(input: SnakeInput): void {
    this.kernel.push(this.pid, 'ui', input);
  }
}