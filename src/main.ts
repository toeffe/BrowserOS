// NovaOS boot entry. Phase 4: the desktop shell plus the Terminal app. The
// kernel, the virtual file system (IndexedDB-backed), the notify/storage/ui
// services, appearance and layout persistence all come up here, then the
// Desktop takes over the page: windows, taskbar, launcher, notifications,
// context menus. Apps that have a UI get main-thread glue built at launch
// (the Terminal's renderer + keystroke bridge for now); file watchers
// registered by apps are fed fs:changed events into per-process pushes; the
// window layout is flushed to kv on pagehide.

import { EventBus } from './kernel/bus';
import { Kernel } from './kernel/kernel';
import { FsService } from './fs/service';
import { IndexedDbStore } from './fs/store';
import { NotifyService } from './services/notify';
import { StorageService } from './services/storage';
import { UiService } from './services/ui';
import { AppearanceManager } from './ui/appearance';
import { LayoutStore } from './ui/layout';
import { Desktop } from './ui/desktop';
import type { GlueContext } from './ui/desktop';
import { TerminalGlue } from './apps/terminal/glue';
import './styles/base.css';
import './styles/desktop.css';

async function boot(): Promise<void> {
  const root = document.getElementById('root');
  if (root === null) {
    throw new Error('index.html is missing #root — cannot boot NovaOS');
  }

  // Persistence + services. One IndexedDB database ("novaos", stores fs+kv)
  // backs the file tree, the appearance settings, the window layout and the
  // shell history (phase 4).
  const store = new IndexedDbStore();
  const bus = new EventBus();
  const fs = new FsService({ store, bus });
  const notify = new NotifyService({ bus });
  const storage = new StorageService({ store, invalidate: () => fs.reset() });
  const ui = new UiService();

  const kernel = new Kernel({ bus, services: { fs, notify, storage, ui } });

  // Appearance and layout are loaded before the desktop mounts, so the first
  // paint already has the right theme, wallpaper and window scene.
  const appearance = new AppearanceManager({ store });
  await appearance.load();
  const layout = new LayoutStore({ store });

  const desktop = new Desktop({
    root,
    bus,
    kernel,
    appearance,
    layout,
    ui,
    glueFactory: (context: GlueContext) =>
      context.manifest.id === 'terminal' ? new TerminalGlue(context) : undefined,
  });
  await desktop.mount();

  // Feed fs watchers: the service tracks which pids watch which paths; the
  // bus event is turned into a per-process push on the 'fs' topic.
  bus.subscribe('fs:changed', (event) => {
    for (const watch of fs.watchersFor(event.path)) {
      kernel.push(watch.pid, 'fs', { path: event.path, op: event.op });
    }
  });

  // Boot finished. (Phase 6 will register the window.novaos automation API
  // and the service worker here.)
  console.warn('NovaOS desktop is up.');
}

void boot().catch((error: unknown) => {
  console.error('NovaOS failed to boot', error);
});