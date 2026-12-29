// Text Editor UI glue (main thread). The body is a plain textarea — real
// keyboard input, no keystroke protocol to translate — plus a toolbar with
// the file path, a Save button and a status line. Ctrl+S (while the window
// is focused) saves, exactly like the button. Dirty state is tracked locally:
// any edit marks the buffer unsaved until the worker confirms a write.

import type { Kernel } from '../../kernel/kernel';
import type { AppWindow } from '../../ui/window';
import type { EditorDirtyTracker } from './dirty';

export interface EditorGlueOptions {
  /** The editor worker's pid; saves are pushed back to it. */
  pid: number;
  /** The window to render into; keydown is observed on `window.element`. */
  window: AppWindow;
  /** The kernel, used to push saves to the worker. */
  kernel: Kernel;
  /**
   * Shared unsaved-changes registry (assistant, plan §4.3): every edit and
   * every settled save is reported so the assistant can warn before writing
   * to a file with unsaved changes. Optional — without it the editor behaves
   * exactly as before.
   */
  dirty?: EditorDirtyTracker;
}

export class EditorGlue {
  private readonly pid: number;
  private readonly kernel: Kernel;
  private readonly dirtyTracker: EditorDirtyTracker | undefined;
  private readonly pathLabel: HTMLElement;
  private readonly statusLabel: HTMLElement;
  private readonly textarea: HTMLTextAreaElement;
  private dirty = false;
  /** The file this buffer came from; null until the worker reports one. */
  private path: string | null = null;

  constructor(options: EditorGlueOptions) {
    this.pid = options.pid;
    this.kernel = options.kernel;
    this.dirtyTracker = options.dirty;

    const root = document.createElement('div');
    root.className = 'nova-editor';

    const toolbar = document.createElement('div');
    toolbar.className = 'nova-editor-toolbar';
    this.pathLabel = document.createElement('span');
    this.pathLabel.className = 'nova-editor-path';
    this.pathLabel.textContent = '(loading…)';
    const saveButton = document.createElement('button');
    saveButton.type = 'button';
    saveButton.className = 'nova-editor-save';
    saveButton.textContent = 'Save';
    saveButton.addEventListener('click', () => this.save());
    this.statusLabel = document.createElement('span');
    this.statusLabel.className = 'nova-editor-status';
    this.statusLabel.textContent = '';
    this.statusLabel.setAttribute('aria-live', 'polite');
    toolbar.append(this.pathLabel, saveButton, this.statusLabel);

    this.textarea = document.createElement('textarea');
    this.textarea.className = 'nova-editor-area';
    this.textarea.setAttribute('aria-label', 'File contents');
    this.textarea.spellcheck = false;
    this.textarea.addEventListener('input', () => {
      this.setDirty(true);
      this.setStatus('Unsaved changes', 'info');
    });

    root.append(toolbar, this.textarea);
    options.window.body.append(root);

    // Ctrl+S saves; everything else belongs to the textarea or the desktop.
    options.window.element.addEventListener('keydown', (event) => {
      if (event.ctrlKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === 's') {
        event.preventDefault();
        this.save();
      }
    });
  }

  /** AppGlue entry point: a load or a status message from the worker. */
  handle(payload: unknown): void {
    if (typeof payload !== 'object' || payload === null) return;
    const message = payload as { kind?: unknown; path?: unknown; text?: unknown; missing?: unknown; message?: unknown; level?: unknown };
    if (message.kind === 'load') {
      if (typeof message.path === 'string') {
        this.pathLabel.textContent = message.path;
        // A different file replaces this buffer: the previous path's unsaved
        // changes (if any) are gone with it.
        if (this.path !== null && this.path !== message.path && this.dirty) this.dirtyTracker?.set(this.path, false);
        this.path = message.path;
      }
      this.textarea.value = typeof message.text === 'string' ? message.text : '';
      this.setDirty(message.missing === true);
      this.setStatus(message.missing === true ? 'New file — save to create it' : 'Loaded', 'info');
      return;
    }
    if (message.kind === 'status') {
      const level = message.level === 'ok' || message.level === 'error' ? message.level : 'info';
      this.setStatus(typeof message.message === 'string' ? message.message : '', level);
      if (level === 'ok') this.setDirty(false);
    }
  }

  private setStatus(text: string, level: 'info' | 'ok' | 'error'): void {
    this.statusLabel.textContent = text;
    this.statusLabel.dataset.level = level;
  }

  /** Local dirty flag plus the shared tracker (assistant, plan §4.3). */
  private setDirty(dirty: boolean): void {
    this.dirty = dirty;
    if (this.path !== null) this.dirtyTracker?.set(this.path, dirty);
  }

  private save(): void {
    this.kernel.push(this.pid, 'ui', { kind: 'save', text: this.textarea.value });
  }
}
