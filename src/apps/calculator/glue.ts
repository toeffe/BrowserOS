// Calculator UI glue (main thread): a Windows 11-style keypad. The pure
// pad state machine lives in keypad.ts — every key, mouse or keyboard, goes
// through press() and re-renders. '=' hands the expression to the worker,
// which runs the (unit-tested) evaluator and posts back a formatted result
// or a refusal; input is ignored until that reply lands. A history toggle
// keeps the last 20 results; clicking one reuses it.

import type { Kernel } from '../../kernel/kernel';
import type { AppWindow } from '../../ui/window';
import { evaluate } from './eval';
import { initialPad, press, type Key, type Pad } from './keypad';
import type { CalcInput } from './protocol';

export interface CalculatorGlueOptions {
  /** The worker's pid; evaluations are pushed back to it. */
  pid: number;
  /** The window to render into. */
  window: AppWindow;
  /** The kernel, used to push evaluations. */
  kernel: Kernel;
}

/** One pad key: display label, the action it fires, its aria text, styling. */
interface KeyDef {
  label: string;
  action: Key | 'equals';
  aria: string;
  modifier?: 'nova-calc-btn--digit' | 'nova-calc-btn--equals';
}

/** The 4 x 6 keypad, in layout order. */
const KEYS: readonly KeyDef[] = [
  { label: '%', action: { t: 'percent' }, aria: 'Percent' },
  { label: 'CE', action: { t: 'ce' }, aria: 'Clear entry' },
  { label: 'C', action: { t: 'c' }, aria: 'Clear' },
  { label: '⌫', action: { t: 'back' }, aria: 'Backspace' },
  { label: '1/x', action: { t: 'inv' }, aria: 'Reciprocal' },
  { label: 'x²', action: { t: 'square' }, aria: 'Square' },
  { label: '√x', action: { t: 'sqrt' }, aria: 'Square root' },
  { label: '÷', action: { t: 'op', v: '/' }, aria: 'Divide' },
  { label: '7', action: { t: 'digit', v: '7' }, aria: 'Seven', modifier: 'nova-calc-btn--digit' },
  { label: '8', action: { t: 'digit', v: '8' }, aria: 'Eight', modifier: 'nova-calc-btn--digit' },
  { label: '9', action: { t: 'digit', v: '9' }, aria: 'Nine', modifier: 'nova-calc-btn--digit' },
  { label: '×', action: { t: 'op', v: '*' }, aria: 'Multiply' },
  { label: '4', action: { t: 'digit', v: '4' }, aria: 'Four', modifier: 'nova-calc-btn--digit' },
  { label: '5', action: { t: 'digit', v: '5' }, aria: 'Five', modifier: 'nova-calc-btn--digit' },
  { label: '6', action: { t: 'digit', v: '6' }, aria: 'Six', modifier: 'nova-calc-btn--digit' },
  { label: '−', action: { t: 'op', v: '-' }, aria: 'Subtract' },
  { label: '1', action: { t: 'digit', v: '1' }, aria: 'One', modifier: 'nova-calc-btn--digit' },
  { label: '2', action: { t: 'digit', v: '2' }, aria: 'Two', modifier: 'nova-calc-btn--digit' },
  { label: '3', action: { t: 'digit', v: '3' }, aria: 'Three', modifier: 'nova-calc-btn--digit' },
  { label: '+', action: { t: 'op', v: '+' }, aria: 'Add' },
  { label: '+/−', action: { t: 'neg' }, aria: 'Negate' },
  { label: '0', action: { t: 'digit', v: '0' }, aria: 'Zero', modifier: 'nova-calc-btn--digit' },
  { label: '.', action: { t: 'dot' }, aria: 'Decimal point', modifier: 'nova-calc-btn--digit' },
  { label: '=', action: 'equals', aria: 'Equals', modifier: 'nova-calc-btn--equals' },
];

/** How many results the history panel keeps. */
const HISTORY_LIMIT = 20;

export class CalculatorGlue {
  private readonly pid: number;
  private readonly kernel: Kernel;
  private readonly exprLabel: HTMLElement;
  private readonly resultLabel: HTMLElement;
  private readonly historyButton: HTMLButtonElement;
  private readonly historyList: HTMLElement;

  private pad: Pad = initialPad;
  /** The last 20 evaluations, newest first; clicking one reuses its result. */
  private history: Array<{ source: string; result: string }> = [];
  /** The expression awaiting the worker's reply, remembered for history. */
  private pendingSource: string | undefined;
  /** True between '=' and the worker's reply; input is ignored. */
  private pending = false;

  constructor(options: CalculatorGlueOptions) {
    this.pid = options.pid;
    this.kernel = options.kernel;

    const root = document.createElement('div');
    root.className = 'nova-calc';
    // The root is the focus proxy for the keyboard: typing works the moment
    // the window opens, and keys bubble up to the window element's handler.
    root.tabIndex = 0;

    const top = document.createElement('div');
    top.className = 'nova-calc-top';
    this.historyButton = document.createElement('button');
    this.historyButton.type = 'button';
    this.historyButton.className = 'nova-calc-btn nova-calc-history-toggle';
    this.historyButton.textContent = 'History';
    this.historyButton.setAttribute('aria-expanded', 'false');
    this.historyButton.addEventListener('click', () => this.toggleHistory());
    top.append(this.historyButton);

    this.historyList = document.createElement('div');
    this.historyList.className = 'nova-calc-history';
    this.historyList.hidden = true;

    this.exprLabel = document.createElement('div');
    this.exprLabel.className = 'nova-calc-expr';

    this.resultLabel = document.createElement('div');
    this.resultLabel.className = 'nova-calc-result';
    this.resultLabel.setAttribute('aria-live', 'polite');

    const padGrid = document.createElement('div');
    padGrid.className = 'nova-calc-pad';
    for (const def of KEYS) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'nova-calc-btn';
      if (def.modifier !== undefined) button.classList.add(def.modifier);
      button.textContent = def.label;
      button.setAttribute('aria-label', def.aria);
      button.addEventListener('click', () => this.apply(def.action));
      padGrid.append(button);
    }

    root.append(top, this.historyList, this.exprLabel, this.resultLabel, padGrid);
    options.window.body.append(root);

    options.window.element.addEventListener('keydown', (event) => this.onKeyDown(event));
    root.focus({ preventScroll: true });
    this.render();
  }

  /** AppGlue entry point: a result or an error from the worker. */
  handle(payload: unknown): void {
    if (typeof payload !== 'object' || payload === null) return;
    const message = payload as { kind?: unknown; result?: unknown; error?: unknown };
    if (message.kind !== 'render') return;
    this.pending = false;
    const result = typeof message.result === 'string' ? message.result : undefined;
    const error = typeof message.error === 'string' ? message.error : undefined;
    if (result !== undefined) {
      const source = this.pendingSource;
      this.pendingSource = undefined;
      if (source !== undefined) {
        this.history = [{ source, result }, ...this.history].slice(0, HISTORY_LIMIT);
      }
      this.pad = { expr: '', entry: result, fresh: true };
    } else if (error !== undefined) {
      // Show the refusal in the display; the next key press clears it.
      this.pendingSource = undefined;
      this.pad = { ...this.pad, error };
    } else {
      // The worker cleared itself (no result, no error): back to square one.
      this.pendingSource = undefined;
      this.pad = initialPad;
    }
    this.render();
  }

  /** Run one pad action; '=' is special — it goes to the worker. */
  private apply(action: Key | 'equals'): void {
    if (this.pending) return; // wait for the worker before anything else
    if (action === 'equals') {
      const source = this.pad.expr + this.pad.entry;
      this.pending = true;
      this.pendingSource = source;
      const input: CalcInput = { kind: 'evaluate', source };
      this.kernel.push(this.pid, 'ui', input);
      return;
    }
    this.pad = press(this.pad, action, evaluate);
    this.render();
  }

  /**
   * Keyboard: digits, . + - * /, Enter or = (evaluate), Backspace (back),
   * Delete (CE) and Escape (C). preventDefault on handled keys keeps the
   * page from scrolling and stops a focused button from also firing on
   * Enter.
   */
  private onKeyDown(event: KeyboardEvent): void {
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    const key = event.key;
    let action: Key | 'equals' | undefined;
    if (/^[0-9]$/.test(key)) action = { t: 'digit', v: key };
    else if (key === '.') action = { t: 'dot' };
    else if (key === '+') action = { t: 'op', v: '+' };
    else if (key === '-') action = { t: 'op', v: '-' };
    else if (key === '*') action = { t: 'op', v: '*' };
    else if (key === '/') action = { t: 'op', v: '/' };
    else if (key === 'Enter' || key === '=') action = 'equals';
    else if (key === 'Backspace') action = { t: 'back' };
    else if (key === 'Delete') action = { t: 'ce' };
    else if (key === 'Escape') action = { t: 'c' };
    else return;
    event.preventDefault();
    this.apply(action);
  }

  private toggleHistory(): void {
    this.historyList.hidden = !this.historyList.hidden;
    this.historyButton.setAttribute('aria-expanded', String(!this.historyList.hidden));
    if (!this.historyList.hidden) this.renderHistory();
  }

  /** Rebuild the history list; only while the panel is open. */
  private renderHistory(): void {
    if (this.historyList.hidden) return;
    this.historyList.textContent = '';
    if (this.history.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'nova-calc-history-empty';
      empty.textContent = 'No history yet';
      this.historyList.append(empty);
      return;
    }
    for (const item of this.history) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'nova-calc-history-item';
      button.textContent = item.result;
      button.title = item.source;
      button.setAttribute('aria-label', `Reuse ${item.result} from ${item.source}`);
      button.addEventListener('click', () => {
        this.pad = { expr: '', entry: item.result, fresh: true };
        this.render();
      });
      this.historyList.append(button);
    }
  }

  private render(): void {
    this.exprLabel.textContent = this.pad.expr;
    this.resultLabel.textContent = this.pad.error ?? this.pad.entry;
    this.resultLabel.classList.toggle('nova-calc-result--error', this.pad.error !== undefined);
    this.renderHistory();
  }
}
