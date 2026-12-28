// UiService unit tests: parameter validation, forwarding to the bound
// handlers, and the exactOptionalPropertyTypes-safe confirm spec. The
// desktop's real handlers are exercised by the Playwright suite; here we
// substitute recording stubs so the validation branches run in node.

import { describe, expect, it } from 'vitest';
import { UiService, type UiHandlers } from './ui';
import type { ThemeMode, UiWindowAction, UiWindowInfo } from '../kernel/syscalls';

interface RecordingHandlers extends UiHandlers {
  confirms: Array<{ title: string; message: string; confirmLabel?: string; cancelLabel?: string }>;
  opens: Array<{ appId: string; args?: Record<string, unknown> }>;
  controls: Array<{ pid: number; action: UiWindowAction }>;
  appearances: Array<{ theme?: ThemeMode; wallpaper?: string }>;
}

function recordingHandlers(options: {
  confirmed?: boolean;
  pid?: number;
  controlOk?: boolean;
  appearance?: { theme: ThemeMode; wallpaper: string };
} = {}): RecordingHandlers {
  const confirms: RecordingHandlers['confirms'] = [];
  const opens: RecordingHandlers['opens'] = [];
  const controls: RecordingHandlers['controls'] = [];
  const appearances: RecordingHandlers['appearances'] = [];
  const windows: UiWindowInfo[] = [
    { pid: 3, appId: 'terminal', title: 'Terminal', minimized: false, maximized: false },
  ];
  // The current appearance, mutated by setAppearance so reads reflect writes.
  let current = options.appearance ?? { theme: 'dark', wallpaper: 'nebula' };
  return {
    confirms,
    opens,
    controls,
    appearances,
    confirm(spec) {
      confirms.push(spec);
      return Promise.resolve(options.confirmed ?? true);
    },
    open(appId, args) {
      opens.push(args === undefined ? { appId } : { appId, args });
      return options.pid ?? 42;
    },
    apps: () => ['terminal', 'files'],
    windows: () => windows,
    windowControl(pid, action) {
      controls.push({ pid, action });
      return options.controlOk ?? true;
    },
    appearance: () => current,
    setAppearance(change) {
      appearances.push(change);
      current = {
        theme: change.theme ?? current.theme,
        wallpaper: change.wallpaper ?? current.wallpaper,
      };
    },
  };
}

function attachedService(handlers: RecordingHandlers): UiService {
  const service = new UiService();
  service.attach(handlers);
  return service;
}

describe('ui service', () => {
  it('refuses every call before attach', async () => {
    const service = new UiService();
    await expect(service.handle('ui.apps', {})).rejects.toThrow('not attached');
  });

  it('ui.confirm validates title and message and reports the user\'s answer', async () => {
    const handlers = recordingHandlers({ confirmed: true });
    const service = attachedService(handlers);
    const outcome = await service.handle('ui.confirm', { title: 'Delete?', message: 'This is forever.' });
    expect(outcome).toEqual({ confirmed: true });
    // The spec keeps the exact strings; absent labels stay absent (no
    // explicit undefined keys).
    expect(handlers.confirms).toEqual([{ title: 'Delete?', message: 'This is forever.' }]);
    await expect(service.handle('ui.confirm', { message: 'no title' })).rejects.toThrow('title');
    await expect(service.handle('ui.confirm', { title: 't' })).rejects.toThrow('message');
  });

  it('ui.confirm forwards confirm/cancel labels when given', async () => {
    const handlers = recordingHandlers();
    const service = attachedService(handlers);
    await service.handle('ui.confirm', { title: 't', message: 'm', confirmLabel: 'Yes', cancelLabel: 'No' });
    expect(handlers.confirms).toEqual([{ title: 't', message: 'm', confirmLabel: 'Yes', cancelLabel: 'No' }]);
  });

  it('ui.open launches with args and returns the pid', async () => {
    const handlers = recordingHandlers({ pid: 42 });
    const service = attachedService(handlers);
    const outcome = await service.handle('ui.open', { appId: 'editor', args: { path: '/notes.txt' } });
    expect(outcome).toEqual({ pid: 42 });
    expect(handlers.opens).toEqual([{ appId: 'editor', args: { path: '/notes.txt' } }]);
  });

  it('ui.open without args passes none, and a non-string appId is refused', async () => {
    const handlers = recordingHandlers();
    const service = attachedService(handlers);
    await service.handle('ui.open', { appId: 'terminal' });
    expect(handlers.opens).toEqual([{ appId: 'terminal' }]);
    await expect(service.handle('ui.open', { appId: 7 })).rejects.toThrow('appId');
  });

  it('ui.apps and ui.windows are answered from the handlers', async () => {
    const handlers = recordingHandlers();
    const service = attachedService(handlers);
    expect(await service.handle('ui.apps', {})).toEqual({ apps: ['terminal', 'files'] });
    expect(await service.handle('ui.windows', {})).toEqual({
      windows: [
        { pid: 3, appId: 'terminal', title: 'Terminal', minimized: false, maximized: false },
      ],
    });
  });

  it('ui.window validates pid and action, then reports whether it landed', async () => {
    const handlers = recordingHandlers({ controlOk: true });
    const service = attachedService(handlers);
    const ok = await service.handle('ui.window', { pid: 3, action: 'minimize' });
    expect(ok).toEqual({ ok: true });
    expect(handlers.controls).toEqual([{ pid: 3, action: 'minimize' }]);
    await expect(service.handle('ui.window', { action: 'focus' })).rejects.toThrow('pid');
    await expect(service.handle('ui.window', { pid: 'three', action: 'focus' })).rejects.toThrow('pid');
    await expect(service.handle('ui.window', { pid: 3, action: 'explode' })).rejects.toThrow('unknown action');
    // An unknown pid lands as ok: false, not an error.
    const missing = recordingHandlers({ controlOk: false });
    const outcome = await attachedService(missing).handle('ui.window', { pid: 99, action: 'focus' });
    expect(outcome).toEqual({ ok: false });
  });

  it('ui.appearance with no params only reads the current values', async () => {
    const handlers = recordingHandlers();
    const service = attachedService(handlers);
    const outcome = await service.handle('ui.appearance', {});
    expect(outcome).toEqual({ theme: 'dark', wallpaper: 'nebula' });
    expect(handlers.appearances).toEqual([]); // nothing was applied
  });

  it('ui.appearance applies theme and/or wallpaper, then reports the result', async () => {
    const handlers = recordingHandlers({ appearance: { theme: 'light', wallpaper: 'ridge' } });
    const service = attachedService(handlers);
    const theme = await service.handle('ui.appearance', { theme: 'light' });
    expect(theme).toEqual({ theme: 'light', wallpaper: 'ridge' });
    expect(handlers.appearances).toEqual([{ theme: 'light' }]); // wallpaper key omitted
    const both = await service.handle('ui.appearance', { theme: 'dark', wallpaper: 'grid' });
    expect(both).toEqual({ theme: 'dark', wallpaper: 'grid' });
    expect(handlers.appearances[1]).toEqual({ theme: 'dark', wallpaper: 'grid' });
  });

  it('ui.appearance refuses bad themes and non-string wallpapers', async () => {
    const handlers = recordingHandlers();
    const service = attachedService(handlers);
    await expect(service.handle('ui.appearance', { theme: 'neon' })).rejects.toThrow('unknown theme');
    await expect(service.handle('ui.appearance', { wallpaper: 42 })).rejects.toThrow('wallpaper');
    expect(handlers.appearances).toEqual([]); // nothing half-applied
  });

  it('unknown methods are refused', async () => {
    const service = attachedService(recordingHandlers());
    await expect(service.handle('ui.definitelyNot', {})).rejects.toThrow('does not implement');
  });
});
