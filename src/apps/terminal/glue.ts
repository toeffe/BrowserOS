// Terminal UI glue (main thread). The shell worker sends RenderCommands via
// kernel `app` messages; this class renders them into the window body as a
// flat list of line divs. Keystrokes travel the other way: keydown on the
// (focused) window element becomes a Keystroke pushed back through the
// kernel's 'ui' topic. The kernel drops pushes to exited processes, so a
// keystroke racing window close is harmless.
//
// The "active" span is where typed characters land and Backspace erases;
// prompt lines additionally carry the blinking caret while the shell waits
// for input (the caret is static under prefers-reduced-motion).

import type { Kernel } from '../../kernel/kernel';
import type { AppWindow } from '../../ui/window';
import type { Keystroke, RenderCommand } from './protocol';

export interface TerminalGlueOptions {
  /** The terminal worker's pid; keystrokes are pushed back to it. */
  pid: number;
  /** The window to render into; keydown is observed on `window.element`. */
  window: AppWindow;
  /** The kernel, used to push keystrokes to the worker. */
  kernel: Kernel;
}

export class TerminalGlue {
  private readonly pid: number;
  private readonly kernel: Kernel;
  private readonly body: HTMLElement;
  private readonly screen: HTMLElement;
  /** The span typed characters land in (and Backspace erases from). */
  private active!: HTMLSpanElement;
  /** The line currently showing the caret, if any. */
  private caret: HTMLDivElement | undefined;

  constructor(options: TerminalGlueOptions) {
    this.pid = options.pid;
    this.kernel = options.kernel;
    this.body = options.window.body;

    const screen = document.createElement('div');
    screen.className = 'nova-term';
    this.screen = screen;
    this.body.append(screen);
    // Start on a plain line; the worker's first prompt replaces the flow.
    this.openLine();

    options.window.element.addEventListener('keydown', (event) => this.onKeydown(event));
  }

  /** AppGlue entry point: one render command from the shell worker. */
  handle(payload: unknown): void {
    if (typeof payload !== 'object' || payload === null) return;
    const command = payload as Partial<RenderCommand>;
    switch (command.kind) {
      case 'print':
        if (typeof command.text === 'string') this.print(command.text);
        return;
      case 'erase':
        this.erase();
        return;
      case 'prompt':
        if (typeof command.text === 'string') this.openLine(command.text);
        return;
      default:
        return;
    }
  }

  /**
   * Append text to the screen. '\n' closes the current line and opens a
   * fresh one; '\x0c' (the `clear` built-in's protocol) wipes everything.
   */
  private print(text: string): void {
    const segments = text.split('\x0c');
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index] as string;
      const chunks = segment.split('\n');
      for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
        const chunk = chunks[chunkIndex] as string;
        if (chunk !== '') this.active.append(document.createTextNode(chunk));
        if (chunkIndex < chunks.length - 1) this.openLine();
      }
      if (index < segments.length - 1) this.clearScreen();
    }
    this.scrollToEnd();
  }

  /** Remove the last character of the active line (Backspace). */
  private erase(): void {
    const text = this.active.textContent;
    if (text === '') return;
    this.active.textContent = text.slice(0, -1);
  }

  /**
   * Open a fresh line. With a `prefix` the line is a prompt: the prefix is
   * rendered in accent colour and the line becomes the caret line.
   */
  private openLine(prefix?: string): void {
    // A previous caret line stops being the caret line.
    if (this.caret !== undefined) this.caret.classList.remove('nova-term-input');
    const line = document.createElement('div');
    line.className = 'nova-term-line';
    const span = document.createElement('span');
    span.className = 'nova-term-text';
    if (prefix !== undefined) {
      line.classList.add('nova-term-input');
      const prompt = document.createElement('span');
      prompt.className = 'nova-term-prompt';
      prompt.textContent = prefix;
      line.append(prompt, span);
      this.caret = line;
    } else {
      line.append(span);
      this.caret = undefined;
    }
    this.screen.append(line);
    this.active = span;
  }

  /** Wipe the screen and start a fresh line to type into. */
  private clearScreen(): void {
    this.screen.replaceChildren();
    this.openLine();
  }

  /** Translate one keydown into a keystroke for the worker. */
  private onKeydown(event: KeyboardEvent): void {
    if (event.isComposing) return; // IME in flight; nothing reliable to send
    if (event.ctrlKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === 'c') {
      event.preventDefault();
      this.kernel.push(this.pid, 'ui', { kind: 'ctrl-c' } satisfies Keystroke);
      return;
    }
    // Everything else with a modifier belongs to the desktop (Alt-Tab,
    // Ctrl+`, Escape priority); let it bubble through untouched.
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    switch (event.key) {
      case 'Backspace':
        event.preventDefault();
        this.kernel.push(this.pid, 'ui', { kind: 'backspace' } satisfies Keystroke);
        return;
      case 'Enter':
        event.preventDefault();
        this.kernel.push(this.pid, 'ui', { kind: 'enter' } satisfies Keystroke);
        return;
      case 'Tab':
        event.preventDefault();
        this.kernel.push(this.pid, 'ui', { kind: 'tab' } satisfies Keystroke);
        return;
      default:
        if (event.key.length === 1) {
          this.kernel.push(this.pid, 'ui', { kind: 'key', key: event.key } satisfies Keystroke);
        }
    }
  }

  /** Keep the newest line in view as output arrives. */
  private scrollToEnd(): void {
    this.body.scrollTop = this.body.scrollHeight;
  }
}