// The ui service: the main-thread surface of the shell — confirm dialogs,
// launching apps, window control, window listings and appearance — all bound
// by the desktop at boot (`attach`). Calls that arrive before binding are
// programming errors: the gateway only routes them when the calling manifest
// declared the capability, and no app is launched before the desktop is up.
//
// Parameter validation lives here (throw → the gateway reports EINVAL/EIO);
// the handlers themselves are thin adapters over Desktop.

import type { SystemService, CallContext } from '../kernel/services';
import type { ThemeMode, UiWindowAction, UiWindowInfo } from '../kernel/syscalls';

const THEME_MODES: readonly ThemeMode[] = ['system', 'light', 'dark'];
const WINDOW_ACTIONS: readonly UiWindowAction[] = [
  'focus',
  'minimize',
  'maximize',
  'restore',
  'close',
  'snapLeft',
  'snapRight',
];

export interface UiHandlers {
  /** Show a confirm dialog; resolves true when the user confirms. */
  confirm(spec: { title: string; message: string; confirmLabel?: string; cancelLabel?: string }): Promise<boolean>;
  /** Launch an installed app by id; returns its pid. */
  open(appId: string, args?: Record<string, unknown>): number;
  /** Ids of every installed app. */
  apps(): string[];
  /** Snapshot of the open windows. */
  windows(): UiWindowInfo[];
  /** Drive one window; false when no window belongs to the pid. */
  windowControl(pid: number, action: UiWindowAction): boolean;
  /** The current appearance values. */
  appearance(): { theme: ThemeMode; wallpaper: string };
  /** Apply appearance changes; the manager ignores unknown wallpaper ids. */
  setAppearance(change: { theme?: ThemeMode; wallpaper?: string }): void;
}

export class UiService implements SystemService {
  private handlers: UiHandlers | undefined;

  /** Bind the main-thread implementations (called once by the desktop). */
  attach(handlers: UiHandlers): void {
    this.handlers = handlers;
  }

  async handle(method: string, params: Record<string, unknown>, _context?: CallContext): Promise<unknown> {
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
        const rawArgs = params['args'];
        const args =
          rawArgs !== undefined && typeof rawArgs === 'object' && rawArgs !== null
            ? (rawArgs as Record<string, unknown>)
            : undefined;
        const pid = handlers.open(appId, args);
        return { pid };
      }
      case 'ui.apps':
        return { apps: handlers.apps() };
      case 'ui.windows':
        return { windows: handlers.windows() };
      case 'ui.window': {
        const pid = params['pid'];
        if (typeof pid !== 'number' || !Number.isFinite(pid)) {
          throw new Error('ui.window requires a numeric "pid"');
        }
        const action = params['action'];
        if (typeof action !== 'string' || !WINDOW_ACTIONS.includes(action as UiWindowAction)) {
          throw new Error(`ui.window: unknown action "${String(action)}"`);
        }
        const ok = handlers.windowControl(pid, action as UiWindowAction);
        return { ok };
      }
      case 'ui.appearance': {
        const theme = params['theme'];
        const wallpaper = params['wallpaper'];
        if (theme !== undefined && !THEME_MODES.includes(theme as ThemeMode)) {
          throw new Error(`ui.appearance: unknown theme "${String(theme)}"`);
        }
        if (wallpaper !== undefined && typeof wallpaper !== 'string') {
          throw new Error('ui.appearance requires a string "wallpaper"');
        }
        // exactOptionalPropertyTypes: build the change object without the
        // keys that were not supplied.
        const change: { theme?: ThemeMode; wallpaper?: string } = {};
        const hasTheme = theme !== undefined && THEME_MODES.includes(theme as ThemeMode);
        const hasWallpaper = typeof wallpaper === 'string';
        if (hasTheme) change.theme = theme as ThemeMode;
        if (hasWallpaper) change.wallpaper = wallpaper as string;
        if (hasTheme || hasWallpaper) handlers.setAppearance(change);
        return handlers.appearance();
      }
      default:
        throw new Error(`ui service does not implement "${method}"`);
    }
  }
}
