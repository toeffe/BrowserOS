// Snake UI glue (main thread). Renders the board as a grid of cells (the grid
// is decorative, so its cells are aria-hidden and a visually hidden live
// status line carries state and score changes to assistive tech). A header
// shows Score, the session Best and Pause; a centered overlay on the board
// offers Play / Resume / Play again. Arrows and WASD steer; Space or Enter
// starts and resumes, Space pauses. The root is the focus proxy: after a
// button is used, focus returns to it, and the game pauses when focus leaves
// the window.

import type { Kernel } from '../../kernel/kernel';
import type { AppWindow } from '../../ui/window';
import { GRID_SIZE } from './logic';
import type { Direction, GameStatus, Point } from './logic';
import type { SnakeInput } from './protocol';

export interface SnakeGlueOptions {
  /** The worker's pid; input is pushed back to it. */
  pid: number;
  /** The window to render into; keydown and focusout are observed on `window.element`. */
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
  private readonly root: HTMLElement;
  private readonly cells: HTMLElement[];
  private readonly scoreLabel: HTMLElement;
  private readonly bestLabel: HTMLElement;
  private readonly pauseButton: HTMLButtonElement;
  private readonly overlay: HTMLElement;
  private readonly overlayText: HTMLElement;
  private readonly overlayButton: HTMLButtonElement;
  private readonly statusLabel: HTMLElement;

  /** Best score this session (glue memory; the worker keeps no stats). */
  private best = 0;
  /** The last announced state/score, so the live region stays quiet. */
  private lastStatus: GameStatus = 'idle';
  private lastScore = 0;

  constructor(options: SnakeGlueOptions) {
    this.pid = options.pid;
    this.kernel = options.kernel;

    const root = document.createElement('div');
    root.className = 'nova-snake';
    // The root is the focus proxy for the keyboard: Space/Enter and steering
    // work the moment the window opens, and focus returns here after a button.
    root.tabIndex = 0;
    this.root = root;
    root.style.setProperty('--n', String(GRID_SIZE));

    // --- header: Score (left), Best (middle), Pause (right)
    const header = document.createElement('div');
    header.className = 'nova-snake-header';
    this.scoreLabel = document.createElement('div');
    this.scoreLabel.className = 'nova-snake-score';
    this.scoreLabel.textContent = 'Score 0';
    this.bestLabel = document.createElement('div');
    this.bestLabel.className = 'nova-snake-best';
    this.bestLabel.textContent = 'Best 0';
    this.pauseButton = document.createElement('button');
    this.pauseButton.type = 'button';
    this.pauseButton.className = 'nova-snake-btn';
    this.pauseButton.textContent = 'Pause';
    this.pauseButton.disabled = true;
    this.pauseButton.addEventListener('click', () => {
      this.push({ kind: 'pause' });
      this.root.focus({ preventScroll: true });
    });
    header.append(this.scoreLabel, this.bestLabel, this.pauseButton);

    // --- stage > board > cells..., then the overlay (absolute, no grid cell)
    const stage = document.createElement('div');
    stage.className = 'nova-snake-stage';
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

    this.overlay = document.createElement('div');
    this.overlay.className = 'nova-snake-overlay';
    this.overlayText = document.createElement('div');
    this.overlayText.className = 'nova-snake-overlay-text';
    this.overlayText.hidden = true;
    this.overlayButton = document.createElement('button');
    this.overlayButton.type = 'button';
    this.overlayButton.className = 'nova-snake-btn';
    this.overlayButton.addEventListener('click', () => {
      this.push({ kind: 'start' });
      this.root.focus({ preventScroll: true });
    });
    this.overlay.append(this.overlayText, this.overlayButton);
    grid.append(this.overlay);
    stage.append(grid);

    // --- visually hidden live region for state and score changes
    this.statusLabel = document.createElement('div');
    this.statusLabel.className = 'nova-snake-status';
    this.statusLabel.setAttribute('aria-live', 'polite');

    root.append(header, stage, this.statusLabel);
    options.window.body.append(root);

    // Steering and start/pause keys, observed on the window element.
    options.window.element.addEventListener('keydown', (event) => this.onKeyDown(event));

    // Pause when focus leaves the window (clicking another window, the
    // desktop, or anything outside `window.element`).
    options.window.element.addEventListener('focusout', (event) => {
      const related = event.relatedTarget;
      if (related instanceof Node && options.window.element.contains(related)) return;
      if (this.lastStatus === 'running') this.push({ kind: 'pause' });
    });

    this.renderOverlay('idle', 0);
    this.announce('idle', 0);
    root.focus({ preventScroll: true });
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

    this.scoreLabel.textContent = `Score ${String(score)}`;
    if (score > this.best) {
      this.best = score;
      this.bestLabel.textContent = `Best ${String(this.best)}`;
    }
    this.pauseButton.disabled = status !== 'running';
    this.renderOverlay(status, score);
    this.announce(status, score);
  }

  /**
   * Arrows and WASD steer; Space or Enter starts and resumes; Space pauses
   * a running game. preventDefault keeps the page from scrolling and stops a
   * focused button from also firing on Enter/Space.
   */
  private onKeyDown(event: KeyboardEvent): void {
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    const direction = KEY_DIRECTIONS[event.key] ?? KEY_DIRECTIONS[event.key.toLowerCase()];
    if (direction !== undefined) {
      event.preventDefault();
      this.push({ kind: 'direction', direction });
      return;
    }
    if (event.key !== ' ' && event.key !== 'Enter') return;
    if (this.lastStatus === 'running') {
      // Only Space pauses; Enter while running is a no-op.
      if (event.key === ' ') {
        event.preventDefault();
        this.push({ kind: 'pause' });
      }
      return;
    }
    event.preventDefault();
    this.push({ kind: 'start' });
  }

  /** The centered overlay: one button — Play, Resume or Play again. */
  private renderOverlay(status: GameStatus, score: number): void {
    this.overlay.hidden = status === 'running';
    if (status === 'running') return;
    if (status === 'over') {
      this.overlayText.hidden = false;
      this.overlayText.textContent = `Game over — Score ${String(score)}`;
      this.overlayButton.textContent = 'Play again';
    } else if (status === 'paused') {
      this.overlayText.hidden = true;
      this.overlayButton.textContent = 'Resume';
    } else {
      this.overlayText.hidden = true;
      this.overlayButton.textContent = 'Play';
    }
  }

  /** Announce state and score changes only — nothing else touches the live region. */
  private announce(status: GameStatus, score: number): void {
    if (status === this.lastStatus && score === this.lastScore) return;
    this.lastStatus = status;
    this.lastScore = score;
    const suffix = status === 'over' ? ' — game over, choose Play again to restart' : '';
    this.statusLabel.textContent = `Score ${String(score)} · ${status}${suffix}`;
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
