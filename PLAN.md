# NovaOS — Plan

A desktop operating system that runs entirely in the browser, written from scratch.
No UI frameworks, no window-manager libraries, no terminal libraries, no virtual-FS
libraries. Everything below the app layer is hand-written on web platform APIs.

## Toolchain (versions observed from the npm registry on 2026-12-27)

| Tool            | Version | Note |
|-----------------|---------|------|
| Node.js         | 22.17.0 | runtime for tooling |
| Vite            | 8.4.6   | build + dev server |
| TypeScript      | 7.1.2   | current stable (native compiler); `tsc --noEmit` for type checks |
| Vitest          | 5.1.2   | unit tests (node environment) |
| ESLint          | 10.17.0 | flat config, via typescript-eslint 8.77.0 |
| Playwright      | 1.66.1  | end-to-end tests |

`typescript-eslint@8.77.0` declares a peer range of `typescript <6.1.0`; the current
stable TypeScript is 7.1.2. The project installs with `legacy-peer-deps` (see
`.npmrc`) and the parser is verified to work with TS 7 at lint time. If it ever
breaks, the fallback is to drop type-aware rules — the lint config is written so
that works without code changes.

Zero runtime dependencies. All devDependencies are tooling only.

## Architecture

```
┌──────────────────────────── main thread (trusted) ────────────────────────────┐
│  kernel/                                                                       │
│    kernel.ts    process table, spawn/kill/signals, hung detection, event bus  │
│    gateway.ts   syscall dispatcher: permission check per call, routes to      │
│                 VFS / proc / notify / storage / ui services                   │
│    app-host.ts  boots one Web Worker per app, wires its MessagePort to the    │
│                 gateway, handles crash/restart                                 │
│  vfs/           in-memory tree + IndexedDB persistence, quota handling        │
│  wm/            window manager: drag/resize/snap/z-order/alt-tab/layout      │
│  ui/            desktop, icons, taskbar, launcher, notifications, menus       │
│  shell/         tokenizer → parser → executor (runs inside terminal worker)   │
└───────────────────────────────────────────────────────────────────────────────┘
        │  one MessagePort per process, discriminated-union messages
        ▼
┌──────────────────────────── workers (isolated) ───────────────────────────────┐
│  apps/<id>/worker.ts   app logic; reaches the system ONLY via sys.* client    │
│  kernel/client.ts      worker-side typed syscall client (promises + ids)      │
│  kernel/spin.ts        built-in CPU-bound process used to demo isolation      │
└───────────────────────────────────────────────────────────────────────────────┘
```

### Process model

- Every app is a **module Web Worker** (bundled by Vite via `new Worker(new URL(...))`).
  Workers cannot touch the DOM or the parent page; the only channel to the system is
  a single `MessagePort` managed by the kernel gateway.
- Message protocol (one port, discriminated by `kind`):
  - `{ kind: 'init', pid }` — kernel → worker at boot.
  - `{ kind: 'syscall', id, method, params }` — worker → kernel.
  - `{ kind: 'sysreply', id, ok, value } | { kind: 'sysreply', id, error: {code, message} }`
    — kernel → worker.
  - `{ kind: 'app', ... }` — app-specific UI ↔ worker traffic (e.g. terminal I/O,
    editor document ops). The kernel does not interpret these; the app host routes
    them to the app's main-thread UI glue.
- `proc.spawn` can create additional worker processes (the `spin` stress process).
- **Crash**: `worker.onerror` / unhandled rejection → process marked exited with
  error, a notification is raised, the window shows a Restart button (real control).
- **Hang**: the gateway tracks in-flight syscall ids per process with a deadline
  (10 s). Expiry marks the process `hung` and raises an event; Task Manager can
  SIGKILL it. A CPU-bound loop that never calls a syscall is detected by the
  kernel's liveness ping (workers answer `sys.ping` on a channel; a busy worker
  cannot) — ping timeout also marks `hung`.
- A crashed or hung app can never freeze the desktop: all heavy work is in workers,
  the main thread only handles DOM, messages and IndexedDB writes.

### Syscall API (typed, enforced)

Every call is checked against the caller's manifest before execution. Denials return
`{ code: 'EPERM' }`.

| Method        | Params                          | Result                     | Permission   |
|---------------|---------------------------------|----------------------------|--------------|
| `fs.read`     | `{ path }`                      | `{ data: Uint8Array, meta }` | `fs.read`  |
| `fs.write`    | `{ path, data }`                | `{ bytes }`                | `fs.write`  |
| `fs.append`   | `{ path, data }`                | `{ bytes }`                | `fs.write`  |
| `fs.stat`     | `{ path }`                      | `{ type, size, mtime, mode, owner }` | `fs.read` |
| `fs.readdir`  | `{ path }`                      | `{ entries: Entry[] }`     | `fs.read`   |
| `fs.mkdir`    | `{ path, recursive }`           | `{ ok }`                   | `fs.write`  |
| `fs.rmdir`    | `{ path, recursive }`           | `{ ok }`                   | `fs.delete` |
| `fs.unlink`   | `{ path }`                      | `{ ok }`                   | `fs.delete` |
| `fs.rename`   | `{ from, to }`                  | `{ ok }`                   | `fs.write` + `fs.delete` on source parent |
| `fs.copy`     | `{ from, to }`                  | `{ ok }`                   | `fs.read` + `fs.write` |
| `fs.trash`    | `{ path }`                      | `{ ok }`                   | `fs.delete` |
| `fs.watch`    | `{ path }`                      | `{ watchId }` (events pushed) | `fs.read` |
| `fs.unwatch`  | `{ watchId }`                   | `{ ok }`                   | `fs.read`   |
| `proc.ps`     | —                               | `ProcessInfo[]`            | `proc.view` |
| `proc.kill`   | `{ pid, signal }`               | `{ ok }`                   | `proc.control` |
| `proc.spawn`  | `{ appId }`                     | `{ pid }`                  | `proc.spawn` |
| `proc.me`     | —                               | `{ pid, owner, permissions }` | (always) |
| `sys.exit`    | `{ code }`                      | (process ends)             | (always)    |
| `sys.ping`    | —                               | `{ ok }`                   | (always)    |
| `notify.show` | `{ title, message, level }`     | `{ ok }`                   | `notify`    |
| `storage.usage` | —                             | `{ usage, quota }`         | `storage`   |
| `storage.reset` | —                            | triggers confirm + wipe    | `storage.admin` |
| `ui.confirm`  | `{ title, message }`            | `boolean`                  | `ui.dialog` |
| `ui.open`     | `{ appId }`                     | `{ ok }`                   | `ui.launch` |

Permission model: coarse capabilities declared in each app's manifest:
`fs.read`, `fs.write`, `fs.delete`, `proc.view`, `proc.control`, `proc.spawn`,
`notify`, `storage`, `storage.admin`, `ui.dialog`, `ui.launch`. The kernel enforces
them on **every** syscall; there is no other path to a resource.

### Manifest shape

```ts
interface AppManifest {
  id: string;            // unique, e.g. "terminal"
  name: string;          // display name
  icon: string;          // inline SVG (original identity, geometric style)
  entry: string;         // worker module URL (resolved by the app registry)
  ui: string;            // main-thread UI glue module
  permissions: Capability[];
  description: string;
  keywords: string[];    // launcher search
}
```

### VFS data model

- In-memory tree of nodes; every mutation is write-through persisted.
- IndexedDB database `novaos` (version 1), two stores:
  - `fs`: key = absolute path, value = `{ kind: 'file' | 'dir', data?: ArrayBuffer,
    meta: { size, mtime, mode, owner } }`
  - `kv`: key/value JSON for system state: `layout` (window rects), `appearance`
    (theme, wallpaper), `history` is kept in the VFS at `/home/user/.history`.
- Paths: absolute, POSIX-style; `.`/`..` collapse at resolve time; trailing `/`
  tolerated. Shell resolves relative paths against the process cwd.
- Trash: `fs.trash` moves nodes to `/.trash/<name>` (rename on conflict: `.1`, `.2`, …).
- Watching: `fs.watch` registers a path with the kernel; mutations publish
  `fs:changed { path, op }` on the event bus; watchers of the path or any ancestor
  receive a pushed `fs:event` message.
- Quota: before writes, `navigator.storage.estimate()` is consulted; `QuotaExceededError`
  from IndexedDB is caught and surfaced as `ENOSPC` to the caller; the UI shows a
  notification. Unit tests inject a failing store to verify the error path.
- Seed on first boot only: `/home/user` (with `welcome.txt`), `/tmp`, `/etc/issue`.

### Window manager

- Windows are `<section>` elements with header (title + close/minimize/maximize
  buttons), body (app UI root), and eight resize handles.
- Drag = pointer events + `setPointerCapture`; resize likewise; positions clamped to
  the desktop area (above the taskbar).
- Edge snapping: dragging within 28 px of the left/right screen edge snaps to that
  half; a translucent preview is shown while dragging.
- Z-order by focus; clicking anywhere in a window focuses it. Minimized windows hide
  but stay running; taskbar buttons toggle focus/restore.
- Alt-Tab cycles windows in reverse z-order. Alt+Tab is captured by some OSes before
  the browser sees it, so **Ctrl+`** is a guaranteed fallback and both are bound.
- Layout (rects, minimized flag, z) persists to `kv:layout` (debounced) and is
  restored on boot.
- Narrow screens (< 1024 px): every window renders full-screen.

### Shell

- Pipeline: `tokenizer` → `parser` (AST) → `executor`.
- AST: program of statements; statements are pipelines of commands with redirections;
  connectors `;`, `&&`, `||`.
- Words support single quotes (literal), double quotes (with `$VAR` expansion),
  backslash escapes, and `$VAR` expansion; `set NAME=VALUE` defines variables.
- Built-ins: `help`, `pwd`, `cd`, `ls`, `cat`, `mkdir`, `rm`, `mv`, `cp`, `echo`,
  `grep`, `ps`, `kill`, `spin`, `touch`, `clear`, `exit`, `history`, `set`.
- History persists to `/home/user/.history`; ArrowUp/Down recall; Tab completes
  commands (first word) or paths (via `fs.readdir`); Ctrl+C clears the input line.

### Apps

| App | Worker logic | Permissions | Notes |
|-----|--------------|-------------|-------|
| Terminal | shell engine | fs.read/write/delete, proc.view/control/spawn, notify | UI glue renders output/input |
| Files | listing + ops | fs.*, ui.dialog | context menus, trash, watch-refresh |
| Text Editor | document model, undo, save | fs.read, fs.write, notify | opens from Files/Terminal args |
| Settings | storage info | storage, storage.admin, ui.dialog | theme, wallpaper, reset |
| Task Manager | process polling | proc.view, proc.control | end / force-end, hung badge |
| Calculator | expression parser (no eval) | — | pure logic |
| Image Viewer | byte fetch | fs.read | renders via object URL |
| Snake (game) | game loop | — | keyboard controlled |

All apps go through the same app host; even the trivial ones are isolated workers,
so there is exactly one execution model.

### UI / accessibility rules

- Light and dark themes via CSS variables; `prefers-color-scheme` + Settings override.
- Visible focus rings everywhere (`:focus-visible`), all controls are real
  `<button>`/`<input>` elements, menus use `role="menu"`/`menuitem`, notifications
  live in an `aria-live="polite"` region, windows have `aria-roledescription="window"`.
- `prefers-reduced-motion`: animations and snap previews disabled.
- Keyboard: launcher (search + arrows + Enter), icons (Enter opens, Shift+F10 or
  right-click for menu), Alt-Tab / Ctrl+` switching, Escape closes menus/dialogs.
- Desktop icons grid, taskbar (launcher button, running apps, clock, notification
  bell), launcher overlay with search, toast notifications + notification center.

### Offline support

A hand-written service worker (`public/sw.js`) caches same-origin GET responses
(cache-first, network fallback) and is registered in production builds only.
After first load the OS works with the network disconnected.

### Testing

- **Vitest (unit, node env)**: VFS (paths, CRUD, move/copy, trash, watch, quota
  error injection), shell tokenizer/parser (pipes, redirection, quoting, variables,
  connectors), permission enforcement (every method × manifest matrix, EPERM paths).
- **Playwright (e2e, against `vite preview`)**:
  1. boot the OS;
  2. Terminal: `echo hello > notes.txt`;
  3. open the file in Text Editor, edit, save;
  4. reload the page; confirm the edit persisted (VFS from IndexedDB);
  5. `spin` a CPU-bound process, kill it from Task Manager, assert the desktop
     still responds (a UI interaction succeeds afterwards);
  6. spawn a process whose manifest lacks `fs.read`, issue `fs.read`, assert EPERM
     (through the real gateway, via the documented `window.novaos` automation API).

### Build phases (app stays runnable after each)

1. Kernel + syscall layer (process table, bus, gateway, app host, typed client) +
   permission unit tests.
2. VFS (tree, IndexedDB persistence, quota, watch, trash) + unit tests.
3. Window manager + desktop shell (icons, taskbar, launcher, notifications).
4. Terminal + command language + parser tests.
5. Apps (Files, Editor, Settings, Task Manager, Calculator, Image Viewer, Snake).
6. Permission hardening, offline service worker, a11y/polish, Playwright suite,
   README.

After each phase: `tsc --noEmit`, `eslint .`, `vitest run`; fix, commit, report.

### Known limitations (to be confirmed/finalized at the end)

- Alt+Tab may be swallowed by the OS on some platforms (hence the Ctrl+` fallback).
- Per-process memory figures are not available from the platform; Task Manager
  shows state/uptime/owner instead of RAM.
- IndexedDB is the persistence layer; OPFS is not used (broader compatibility).
- No multi-user: one user (`user`) owns all files.

---

## Addendum — integration phases (docs/INTEGRATION_PLAN.md)

The sections above are the original design. The integration (Phases 0–5)
extended it as follows; `docs/PROGRESS.md` is the authoritative record.

### New syscalls and capabilities

The AI service adds six methods, enforced by the same per-call permission
check as everything else. New capabilities: `ai.llm`, `ai.speech`, `ai.mic`.

| Method        | Params                                        | Result            | Permission   |
|---------------|-----------------------------------------------|-------------------|--------------|
| `ai.load`     | `{ modelId }`                                 | `{ ok }` + pushed progress/ready events | `ai.llm` |
| `ai.generate` | `{ jobId, messages, params? }`                | `{ ok }` + streamed `gen.delta`/`gen.done`/`gen.error` pushes | `ai.llm` |
| `ai.cancel`   | `{ jobId }`                                   | `{ ok }`          | `ai.llm`     |
| `ai.speak`    | `{ text, voice? }`                            | `{ ok }` + `speech.start`/`speech.end` pushes | `ai.speech` |
| `ai.hush`     | —                                             | `{ ok }` (cancels generation + speech, not the mic) | `ai.speech` |
| `ai.listen`   | `{ on, deviceId? }`                           | `{ ok }` + `asr.*` pushes | `ai.mic` |

Results stream back on the `ai` push topic; a process that exits mid-generation
has its job cancelled and its output dropped.

### New apps

| App | What it is | Permissions |
|-----|------------|-------------|
| Tetris | The vendored game (`public/games/tetris/`, pinned upstream commit) with a host bridge: settings, key bindings, agent commands, multiplayer | none of its own (the iframe is the app) |
| Assistant | Voice/typed OS control: deterministic parser first, LLM tool intents validated and confirm-gated before execution | `fs.read`, `fs.write`, `fs.delete`, `proc.view`, `proc.control`, `ui.launch`, `ui.windows`, `ui.appearance`, `notify`, `ai.llm`, `ai.speech`, `ai.mic` |

(`ai-test` is a dev/test-only manifest for the eval harness; it is gated out
of production builds.)

### The iframe exception to the worker model

Every app is a module Web Worker — except the Tetris game, which is a vendored
iframe running its own scripts (PeerJS, audio, game loop). The window manager
hosts it like any window; the kernel sees the *shell* as the process, and the
iframe is isolated by the browser's own origin rules plus the app's
cross-origin isolation (COOP/COEP) so its SharedArrayBuffer/WASM paths work.
Closing the window removes the iframe, which stops its audio and peers. This
is the single documented exception; `docs/INTEGRATION_PLAN.md` §1 records the
decision and its verification.

### Third-party runtime code

The original plan assumed zero runtime dependencies; that still holds for npm
packages, but the integration ships third-party **runtime code**: wllama
(MIT, vendored), the sanoASR engine + weights, Paradee EN/DA TTS, PeerJS (all
pinned/hash-verified via `npm run vendor`), onnxruntime-web 1.31.1 and
spellophone (GPL-3.0-or-later) from the jsDelivr CDN at runtime. Full list and
open licence flags: `THIRD_PARTY_NOTICES.md`.
