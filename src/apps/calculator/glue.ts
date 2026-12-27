// Calculator UI glue (main thread). The expression line is a real input —
// typing goes straight into it; Enter or the Evaluate button pushes the
// expression to the worker, which runs the (unit-tested) evaluator and posts
// back a formatted result or a refusal. Clear wipes both lines.

import type { Kernel } from '../../kernel/kernel';
import type { AppWindow } from '../../ui/window';
import type { CalcInput } from './protocol';

export interface CalculatorGlueOptions {
  /** The worker's pid; evaluations are pushed back to it. */
  pid: number;
  /** The window to render into. */
  window: AppWindow;
  /** The kernel, used to push evaluations. */
  kernel: Kernel;
}

export class CalculatorGlue {
  private readonly pid: number;
  private readonly kernel: Kernel;
  private readonly input: HTMLInputElement;
  private readonly resultLabel: HTMLElement;
  private readonly errorLabel: HTMLElement;

  constructor(options: CalculatorGlueOptions) {
    this.pid = options.pid;
    this.kernel = options.kernel;

    const root = document.createElement('div');
    root.className = 'nova-calc';

    this.input = document.createElement('input');
    this.input.type = 'text';
    this.input.className = 'nova-calc-input';
    this.input.setAttribute('aria-label', 'Expression');
    this.input.setAttribute('autocomplete', 'off');
    this.input.setAttribute('spellcheck', 'false');
    this.input.placeholder = 'e.g. (2 + 3) * 4 ^ 2';
    this.input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        this.evaluate();
      }
    });

    const evaluateButton = document.createElement('button');
    evaluateButton.type = 'button';
    evaluateButton.className = 'nova-calc-btn';
    evaluateButton.textContent = '=';
    evaluateButton.setAttribute('aria-label', 'Evaluate expression');
    evaluateButton.addEventListener('click', () => this.evaluate());

    const clearButton = document.createElement('button');
    clearButton.type = 'button';
    clearButton.className = 'nova-calc-btn';
    clearButton.textContent = 'C';
    clearButton.setAttribute('aria-label', 'Clear');
    clearButton.addEventListener('click', () => this.clear());

    const controls = document.createElement('div');
    controls.className = 'nova-calc-controls';
    controls.append(evaluateButton, clearButton);

    this.resultLabel = document.createElement('div');
    this.resultLabel.className = 'nova-calc-result';
    this.resultLabel.setAttribute('aria-live', 'polite');
    this.resultLabel.textContent = '';

    this.errorLabel = document.createElement('div');
    this.errorLabel.className = 'nova-calc-error';
    this.errorLabel.setAttribute('role', 'alert');
    this.errorLabel.hidden = true;

    const rows = document.createElement('div');
    rows.className = 'nova-calc-row';
    rows.append(this.input, controls);

    root.append(rows, this.resultLabel, this.errorLabel);
    options.window.body.append(root);
    this.input.focus();
  }

  /** AppGlue entry point: a result or an error from the worker. */
  handle(payload: unknown): void {
    if (typeof payload !== 'object' || payload === null) return;
    const message = payload as { kind?: unknown; result?: unknown; error?: unknown };
    if (message.kind !== 'render') return;
    const result = typeof message.result === 'string' ? message.result : undefined;
    const error = typeof message.error === 'string' ? message.error : undefined;
    this.errorLabel.hidden = error === undefined;
    if (error !== undefined) this.errorLabel.textContent = error;
    this.resultLabel.textContent = result ?? '';
  }

  private evaluate(): void {
    const input: CalcInput = { kind: 'evaluate', source: this.input.value };
    this.kernel.push(this.pid, 'ui', input);
  }

  private clear(): void {
    this.input.value = '';
    this.resultLabel.textContent = '';
    this.errorLabel.hidden = true;
    this.kernel.push(this.pid, 'ui', { kind: 'clear' });
    this.input.focus();
  }
}