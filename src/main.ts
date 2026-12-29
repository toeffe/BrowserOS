// NovaOS boot entry. Phase 5: the desktop shell plus the full app set —
// Terminal, Files, Text Editor, Settings, Task Manager, Calculator, Image
// Viewer and Snake. The kernel, the virtual file system (IndexedDB-backed),
// the notify/storage/ui services, appearance and layout persistence all come
// up here, then the Desktop takes over the page: windows, taskbar, launcher,
// notifications, context menus. Every app with a UI gets main-thread glue
// built at launch; file watchers registered by apps are fed fs:changed events
// into per-process pushes; the window layout is flushed to kv on pagehide.

import { EventBus } from './kernel/bus';
import { Kernel } from './kernel/kernel';
import type { SyscallOutcome } from './kernel/gateway';
import type { ProcessInfo, UiWindowInfo, AiChatMessage } from './kernel/syscalls';
import { parseIntent, type Intent } from './agent/intents';
import { SYSTEM_PROMPT, DEFAULT_GEN_PARAMS, RETRY_PROMPT, interpret, type Interpretation } from './agent/agent';
import { getManifest } from './apps/registry';
import { FsService } from './fs/service';
import { IndexedDbStore } from './fs/store';
import { NotifyService } from './services/notify';
import { StorageService } from './services/storage';
import { UiService } from './services/ui';
import { AiService, type AiPush, type AiState } from './services/ai/service';
import { AppearanceManager } from './ui/appearance';
import { LayoutStore } from './ui/layout';
import { Desktop } from './ui/desktop';
import type { GlueContext } from './ui/desktop';
import { TerminalGlue } from './apps/terminal/glue';
import { FilesGlue } from './apps/files/glue';
import { EditorGlue } from './apps/editor/glue';
import { SettingsGlue } from './apps/settings/glue';
import { TaskManagerGlue } from './apps/taskmanager/glue';
import { CalculatorGlue } from './apps/calculator/glue';
import { ImageViewerGlue } from './apps/imageviewer/glue';
import { SnakeGlue } from './apps/snake/glue';
import { SpinGlue } from './apps/spin/glue';
import { TetrisGlue } from './apps/tetris/glue';
import { AssistantGlue } from './apps/assistant/glue';
import { EditorDirtyTracker } from './apps/editor/dirty';
import './styles/base.css';
import './styles/desktop.css';
import './styles/apps.css';

/**
 * Resolve once the page has fully loaded — every subresource, including the
 * stylesheets, has arrived and been applied. Engines warn when JavaScript
 * forces a layout before that point, and a forced layout on a still-unstyled
 * page measures the wrong geometry. NovaOS's first layout pass reads real
 * pixels (the taskbar's height for window clamping, restored window scenes),
 * so we hold the desktop mount until `load`; the first paint is then styled
 * and correctly measured, with no flash of unstyled content.
 */
function waitForPageLoad(): Promise<void> {
  if (document.readyState === 'complete') return Promise.resolve();
  return new Promise<void>((resolve) => {
    window.addEventListener('load', () => resolve(), { once: true });
  });
}

/**
 * The dev/test automation API (`window.novaos`): launch apps, list
 * processes and windows, and issue syscalls *as a given installed manifest*
 * — the gateway's real permission checks apply, so tests can assert both
 * success and EPERM. Excluded from production builds (see the gate below).
 */
interface NovaosBridge {
  /** Launch an installed app; returns its pid. */
  launch(appId: string, args?: Record<string, unknown>): number;
  /** Snapshot of the process table. */
  processes(): ProcessInfo[];
  /** Snapshot of the open windows. */
  windows(): UiWindowInfo[];
  /**
   * Issue one syscall as the named app's manifest. Resolves to the gateway
   * outcome (`{ok, value}` or `{ok: false, error}`); throws only for unknown
   * app ids.
   */
  call(appId: string, method: string, params: Record<string, unknown>): Promise<SyscallOutcome>;
  /**
   * AI pushes collected for pid-0 (`call`) calls, oldest first. The ai
   * service emits engine results as bus events; main.ts forwards real
   * processes' events to their workers and mirrors these here.
   */
  aiEvents(): AiPush[];
  /** Live AI engine state: loaded model, generation, speech and mic. */
  aiState(): AiState;
  /**
   * The agent's deterministic stages — the parser, the LLM fallback's request
   * builder and the model-output validator. The eval harness
   * (scripts/eval-agent) drives them through the app's own code paths; like
   * the rest of the bridge, test builds only.
   */
  agent: {
    parse(text: string): Intent | null;
    fallbackRequest(text: string): {
      messages: AiChatMessage[];
      params: Record<string, unknown>;
      retryPrompt: string;
    };
    interpret(raw: string): Interpretation | null;
  };
}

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
  const ai = new AiService({ bus });

  const kernel = new Kernel({ bus, services: { fs, notify, storage, ui, ai } });

  // Appearance and layout are loaded before the desktop mounts, so the first
  // paint already has the right theme, wallpaper and window scene.
  const appearance = new AppearanceManager({ store });
  await appearance.load();
  const layout = new LayoutStore({ store });

  // Assistant wiring (plan §4.3/§4.5). The editor dirty tracker is shared:
  // EditorGlue reports per-path unsaved state, and every change is relayed
  // to the assistant worker (which keeps a synchronous mirror) so it can
  // warn before writing over unsaved edits. The assistant pid stays null
  // until the app first launches; pushes to a null/exited pid are skipped.
  const editorDirty = new EditorDirtyTracker();
  let assistantPid: number | null = null;
  let assistantMicOn = false;
  /** The running TetrisGlue, if any — the agent-tetris host bridge target. */
  let tetrisGlue: TetrisGlue | null = null;

  const desktop = new Desktop({
    root,
    bus,
    kernel,
    appearance,
    layout,
    ui,
    glueFactory: (context: GlueContext) => {
      switch (context.manifest.id) {
        case 'terminal':
          return new TerminalGlue(context);
        case 'files':
          return new FilesGlue({
            pid: context.pid,
            window: context.window,
            kernel: context.kernel,
            launch: context.launch,
          });
        case 'editor':
          return new EditorGlue({ pid: context.pid, window: context.window, kernel: context.kernel, dirty: editorDirty });
        case 'settings':
          return new SettingsGlue({
            pid: context.pid,
            window: context.window,
            kernel: context.kernel,
            appearance,
          });
        case 'taskmanager':
          return new TaskManagerGlue({ pid: context.pid, window: context.window, kernel: context.kernel });
        case 'calculator':
          return new CalculatorGlue({ pid: context.pid, window: context.window, kernel: context.kernel });
        case 'imageviewer': {
          // The assistant's ui.open passes {path}; seed the viewer's input
          // with it (plan §4.2). Restores and plain launches pass nothing.
          const launchPath = typeof context.args?.['path'] === 'string' ? context.args['path'] : undefined;
          return new ImageViewerGlue({
            pid: context.pid,
            window: context.window,
            kernel: context.kernel,
            ...(launchPath !== undefined ? { defaultPath: launchPath } : {}),
          });
        }
        case 'snake':
          return new SnakeGlue({ pid: context.pid, window: context.window, kernel: context.kernel });
        case 'spin':
          // Spin explains itself on the main thread: the worker is stuck in
          // its endless loop by design, so the UI must not depend on it.
          return new SpinGlue({ window: context.window });
        case 'tetris': {
          const glue = new TetrisGlue({ window: context.window });
          tetrisGlue = glue;
          return glue;
        }
        case 'assistant': {
          assistantPid = context.pid;
          const glue = new AssistantGlue({
            pid: context.pid,
            window: context.window,
            kernel,
            onMicChange: (on) => {
              assistantMicOn = on;
              desktop.setMicListening(on);
            },
            onTetrisCommand: (command, mode) => tetrisGlue?.sendHostCommand(command, mode),
          });
          // Replay current dirty state: files edited before the assistant
          // launched must still trigger the unsaved-changes warning.
          for (const path of editorDirty.dirtyPaths()) {
            kernel.push(context.pid, 'ui', { kind: 'editor-dirty', path, dirty: true });
          }
          return glue;
        }
        default:
          // Nothing else is headless — every installed app with a UI has a
          // case above.
          return undefined;
      }
    },
    mic: {
      // Taskbar mic button + Ctrl+Space (plan §4.5): bring the assistant up
      // if needed, then toggle its mic. The worker reports the resulting
      // state back through onMicChange.
      onToggle: () => {
        if (assistantPid === null) {
          try {
            assistantPid = desktop.launch('assistant');
          } catch (error) {
            console.error('NovaOS could not open the assistant', error);
            return;
          }
        }
        kernel.push(assistantPid, 'ui', { kind: 'mic', on: !assistantMicOn });
      },
    },
  });
  // Hold the mount until the page is fully loaded so the first layout pass
  // (window clamping, restored scenes) measures styled geometry — see
  // waitForPageLoad.
  await waitForPageLoad();
  await desktop.mount();

  // Invite links open inside the desktop: /?app=tetris&lobby=CODE. Windows
  // restored during the mount above already saw the same parameters (their
  // glue reads location.search at construction, because restore launches
  // without args); this path covers apps that were not in the saved scene.
  // Launch them with the lobby in the launch args, then clean the URL so a
  // reload does not re-join the same lobby by accident.
  const params = new URLSearchParams(window.location.search);
  const appId = params.get('app');
  if (appId !== null && getManifest(appId) !== undefined) {
    const lobby = params.get('lobby');
    try {
      desktop.launch(appId, lobby === null ? undefined : { lobby });
    } catch (error) {
      console.error(`NovaOS could not open "${appId}" from the invite link`, error);
    }
    window.history.replaceState({}, '', window.location.pathname);
  }

  // Feed fs watchers: the service tracks which pids watch which paths; the
  // bus event is turned into a per-process push on the 'fs' topic.
  bus.subscribe('fs:changed', (event) => {
    for (const watch of fs.watchersFor(event.path)) {
      kernel.push(watch.pid, 'fs', { path: event.path, op: event.op });
    }
  });

  // Relay Text Editor unsaved-changes state to the assistant worker (plan
  // §4.3). Skipped while the assistant is not running; its launch replays
  // the current dirty state instead.
  editorDirty.onChange((path, dirty) => {
    if (assistantPid !== null) kernel.push(assistantPid, 'ui', { kind: 'editor-dirty', path, dirty });
  });

  // A closed assistant window clears the mic wiring: the next Ctrl+Space
  // launches a fresh instance.
  bus.subscribe('process:exited', (event) => {
    if (event.pid !== assistantPid) return;
    assistantPid = null;
    assistantMicOn = false;
    desktop.setMicListening(false);
  });

  // AI engine results: the ai service emits them as bus events; forward each
  // to the calling process on the 'ai' topic. Pid 0 is the dev/test bridge's
  // callAs — there is no process to receive a push, so the bridge mirrors
  // those events onto `window.novaos.aiEvents()` instead (production builds
  // never construct the bridge).
  const aiPushes: AiPush[] = [];
  bus.subscribe('ai:push', (event) => {
    if (event.pid === 0) {
      aiPushes.push(event.payload as AiPush);
      // Bounded: a long session must not grow the array without limit.
      if (aiPushes.length > 500) aiPushes.splice(0, aiPushes.length - 500);
      return;
    }
    kernel.push(event.pid, 'ai', event.payload);
  });

  // The service worker, production builds only: GitHub Pages cannot send
  // COOP/COEP headers, so sw.js adds them to every response and asks for one
  // reload after the first install (the sessionStorage flag makes that a
  // single reload per tab — never a loop). The e2e `--mode test` builds
  // keep the worker out: they run against `vite preview`, which sends the
  // headers itself, and must not reload under test.
  if (import.meta.env.MODE === 'production' && 'serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (event: MessageEvent) => {
      const data = event.data as { type?: unknown } | undefined;
      if (data?.type === 'novaos-sw-ready' && sessionStorage.getItem('novaos-sw-reloaded') === null) {
        sessionStorage.setItem('novaos-sw-reloaded', '1');
        window.location.reload();
      }
    });
    void navigator.serviceWorker.register('/sw.js');
  }

  // The automation API. Present only in dev and test builds; production
  // builds must not expose it (the Playwright suite asserts its absence).
  if (import.meta.env.DEV || import.meta.env.MODE === 'test') {
    let callSeq = 0;
    const bridge: NovaosBridge = {
      launch: (appId, args) => desktop.launch(appId, args),
      processes: () => kernel.snapshot(),
      windows: () => desktop.windowInfos(),
      async call(appId, method, params) {
        const manifest = getManifest(appId);
        if (manifest === undefined) throw new Error(`no app is installed with id "${appId}"`);
        callSeq += 1;
        return kernel.callAs(manifest, callSeq, method, params);
      },
      aiEvents: () => [...aiPushes],
      aiState: () => ai.state(),
      agent: {
        parse: (text) => parseIntent(text),
        fallbackRequest: (text) => ({
          // Exactly what runLlmLoop() sends on step one of a fresh turn: the
          // system prompt, the utterance, and the tool-selection defaults.
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: text },
          ],
          params: { ...DEFAULT_GEN_PARAMS },
          retryPrompt: RETRY_PROMPT,
        }),
        interpret: (raw) => interpret(raw),
      },
    };
    Object.defineProperty(window, 'novaos', { value: bridge, configurable: true });
  }
  console.warn('NovaOS desktop is up.');
}

void boot().catch((error: unknown) => {
  console.error('NovaOS failed to boot', error);
});