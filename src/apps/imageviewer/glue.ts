// Image Viewer UI glue (main thread). A path line plus an Open button ask
// the worker to read a file; an SVG comes back as a data URL rendered into
// an <img> (scripts never run inside <img>), anything else shows an error.
// The path input keeps the last successfully opened path so the next Open is
// one click away.

import type { Kernel } from '../../kernel/kernel';
import type { AppWindow } from '../../ui/window';
import type { ViewerInput } from './protocol';

export interface ImageViewerGlueOptions {
  /** The worker's pid; open requests are pushed back to it. */
  pid: number;
  /** The window to render into. */
  window: AppWindow;
  /** The kernel, used to push open requests. */
  kernel: Kernel;
  /** The path pre-filled when the window opens. */
  defaultPath?: string;
}

const SAMPLE_PATH = '/home/user/pictures/nova-logo.svg';

export class ImageViewerGlue {
  private readonly pid: number;
  private readonly kernel: Kernel;
  private readonly input: HTMLInputElement;
  private readonly image: HTMLImageElement;
  private readonly imageWrap: HTMLElement;
  private readonly errorLabel: HTMLElement;

  constructor(options: ImageViewerGlueOptions) {
    this.pid = options.pid;
    this.kernel = options.kernel;

    const root = document.createElement('div');
    root.className = 'nova-viewer';

    const toolbar = document.createElement('div');
    toolbar.className = 'nova-viewer-toolbar';
    this.input = document.createElement('input');
    this.input.type = 'text';
    this.input.className = 'nova-viewer-input';
    this.input.setAttribute('aria-label', 'Image path');
    this.input.setAttribute('autocomplete', 'off');
    this.input.setAttribute('spellcheck', 'false');
    this.input.value = options.defaultPath ?? SAMPLE_PATH;
    this.input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        this.open();
      }
    });
    const openButton = document.createElement('button');
    openButton.type = 'button';
    openButton.className = 'nova-viewer-btn';
    openButton.textContent = 'Open';
    openButton.addEventListener('click', () => this.open());
    toolbar.append(this.input, openButton);

    this.imageWrap = document.createElement('div');
    this.imageWrap.className = 'nova-viewer-stage';
    this.image = document.createElement('img');
    this.image.className = 'nova-viewer-img';
    this.image.setAttribute('alt', 'The opened image');
    this.imageWrap.append(this.image);

    this.errorLabel = document.createElement('div');
    this.errorLabel.className = 'nova-viewer-error';
    this.errorLabel.setAttribute('role', 'alert');
    this.errorLabel.hidden = true;

    root.append(toolbar, this.imageWrap, this.errorLabel);
    options.window.body.append(root);

    // Show something on first paint so the window is never blank: open the
    // pre-filled path right away.
    void this.open();
  }

  /** AppGlue entry point: a shown image or an error from the worker. */
  handle(payload: unknown): void {
    if (typeof payload !== 'object' || payload === null) return;
    const message = payload as { kind?: unknown; dataUrl?: unknown; message?: unknown };
    if (message.kind === 'show') {
      const dataUrl = typeof message.dataUrl === 'string' ? message.dataUrl : '';
      this.errorLabel.hidden = true;
      this.image.src = dataUrl;
      return;
    }
    if (message.kind === 'error') {
      this.errorLabel.hidden = false;
      this.errorLabel.textContent = typeof message.message === 'string' ? message.message : 'Could not open that file.';
      this.image.removeAttribute('src');
    }
  }

  private open(): void {
    const input: ViewerInput = { kind: 'open', path: this.input.value.trim() };
    if (input.path === '') return;
    this.kernel.push(this.pid, 'ui', input);
  }
}