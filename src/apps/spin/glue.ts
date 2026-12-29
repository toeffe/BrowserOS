import type { AppWindow } from '../../ui/window';

export class SpinGlue {
  constructor(options: { window: AppWindow }) {
    const root = document.createElement('div');
    root.className = 'nova-spin';
    const add = (tag: string, text: string): void => {
      const el = document.createElement(tag);
      el.textContent = text;
      root.append(el);
    };
    add('h2', 'Hang test running');
    add('p', 'This app is stuck in an endless loop on purpose. It uses CPU until you end it.');
    add('p', 'Try it: open Task Manager, find Spin, and choose Force End. The rest of the desktop keeps working.');
    options.window.body.append(root);
  }

  handle(): void {
    // The worker never sends anything.
  }
}
