// The ui service: `ui.confirm` shows a modal dialog on the main thread and
// resolves when the user picks an action; `ui.open` launches an app. Both
// need main-thread capabilities, so the desktop shell binds the actual
// implementations at boot (`attach`). Calls that arrive before binding are
// programming errors — the gateway only routes them when the calling
// manifest declared the capability, and no app is launched before the
// desktop is up.

import type { SystemService } from '../kernel/services';

export interface UiHandlers {
  /** Show a confirm dialog; resolves true when the user confirms. */
  confirm(spec: { title: string; message: string; confirmLabel?: string; cancelLabel?: string }): Promise<boolean>;
  /** Launch an installed app by id. */
  open(appId: string): void;
}

export class UiService implements SystemService {
  private handlers: UiHandlers | undefined;

  /** Bind the main-thread implementations (called once by the desktop). */
  attach(handlers: UiHandlers): void {
    this.handlers = handlers;
  }

  async handle(method: string, params: Record<string, unknown>): Promise<unknown> {
    const handlers = this.handlers;
    if (handlers === undefined) throw new Error('ui service is not attached yet');
    switch (method) {
      case 'ui.confirm': {
        const title = params['title'];
        const message = params['message'];
        if (typeof title !== 'string' || typeof message !== 'string') {
          throw new Error('ui.confirm requires string "title" and "message"');
        }
        const confirmLabel = typeof params['confirmLabel'] === 'string' ? params['confirmLabel'] : undefined;
        const cancelLabel = typeof params['cancelLabel'] === 'string' ? params['cancelLabel'] : undefined;
        // exactOptionalPropertyTypes: omit the keys entirely rather than
        // assigning explicit undefined.
        const spec: { title: string; message: string; confirmLabel?: string; cancelLabel?: string } = { title, message };
        if (confirmLabel !== undefined) spec.confirmLabel = confirmLabel;
        if (cancelLabel !== undefined) spec.cancelLabel = cancelLabel;
        const confirmed = await handlers.confirm(spec);
        return { confirmed };
      }
      case 'ui.open': {
        const appId = params['appId'];
        if (typeof appId !== 'string') throw new Error('ui.open requires a string "appId"');
        handlers.open(appId);
        return { ok: true };
      }
      default:
        throw new Error(`ui service does not implement "${method}"`);
    }
  }
}
