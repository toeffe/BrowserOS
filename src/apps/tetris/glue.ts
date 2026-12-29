// Tetris UI glue (main thread). The game itself is the vendored VibeTrisimo
// bundle running in a same-origin iframe; this glue owns the frame and the
// bridge between the desktop and the game:
//
//   - the frame is aimed at ?lobby=CODE when the OS URL carries an invite
//     (glue reads location.search at construction, because the desktop
//     launches restored windows without args and single-instance launches
//     ignore args), or when the worker forwards a lobby code;
//   - clicking inside the frame raises the window (a synthetic pointerdown on
//     the window element runs the desktop's focus/raise hooks) without moving
//     keyboard focus off the frame (the element's focus listener hands focus
//     straight back to the frame);
//   - Alt+Tab and Ctrl+` are forwarded from the frame to the desktop so window
//     switching works while the game has the keyboard; every other key — game
//     keys and Escape included — stays in the game;
//   - while the user drags or resizes the window (a trusted pointerdown on the
//     chrome, outside the body), the frame is inert (pointer-events: none) so
//     the game document does not react to the gesture;
//   - minimize/restore posts {type:'novaos:visibility'} to the frame, which
//     keeps a multiplayer match running while the window is hidden;
//   - host-bridge commands (start/pause/resume/mute) travel through
//     sendHostCommand(); acks come back on this window and failures are logged.

import type { AppWindow } from '../../ui/window';

export interface TetrisGlueOptions {
  /** The window the frame lives in; its element and body are observed. */
  window: AppWindow;
}

const GAME_PATH = '/games/tetris/index.html';
const GAME_TITLE = 'VibeTrisimo';

/**
 * Normalize a lobby code exactly like the game does (getLobbyUrlCode in
 * app.js): uppercase, drop everything but A-Z0-9, keep at most 5 characters,
 * and accept only a complete code.
 */
function normalizeLobbyCode(code: string): string | null {
  const clean = code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
  return clean.length === 5 ? clean : null;
}

/** The lobby code carried by a query string, normalized, or null. */
function lobbyCodeFromSearch(search: string): string | null {
  const params = new URLSearchParams(search);
  const code = params.get('lobby');
  return code === null ? null : normalizeLobbyCode(code);
}

export class TetrisGlue {
  private readonly window: AppWindow;
  private readonly frame: HTMLIFrameElement;
  /** The lobby the frame is aimed at (from the URL or a worker post). */
  private lobbyCode: string | null;
  /** True once the game document has loaded and the listeners below are wired. */
  private loaded = false;
  /** Mirror of the game's mute state, kept in sync by host-ack messages. */
  private muted = false;
  /** Host commands that arrived before the game document was ready. */
  private readonly pendingHostCommands: { command: string; mode?: string }[] = [];

  constructor(options: TetrisGlueOptions) {
    this.window = options.window;

    // An invite link (?app=tetris&lobby=CODE) still carries its code in the
    // address bar while the desktop restores or launches the window — main.ts
    // cleans the URL only after this. Point the frame at the lobby so the game
    // auto-joins on a navigate-type load (a fresh iframe src is 'navigate').
    this.lobbyCode = lobbyCodeFromSearch(window.location.search);

    const frame = document.createElement('iframe');
    frame.className = 'nova-tetris-frame';
    frame.src = this.lobbyCode === null ? GAME_PATH : `${GAME_PATH}?lobby=${this.lobbyCode}`;
    frame.title = GAME_TITLE;
    // The game copies invite links (clipboard) and plays sound (autoplay).
    frame.setAttribute('allow', 'autoplay; clipboard-write; fullscreen');
    options.window.body.append(frame);
    this.frame = frame;

    // Minimize/restore flips the `hidden` attribute on the window element;
    // mirror it into the frame so the game can pause its logic while hidden
    // (the vendored app.js listens for novaos:visibility and keeps multiplayer
    // matches running through syncBackgroundLogicTimer()). The observer is not
    // stored: an observer with an active target stays reachable through it.
    new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type !== 'attributes' || mutation.attributeName !== 'hidden') continue;
        const target = this.frame.contentWindow;
        if (target === null) continue;
        target.postMessage({ type: 'novaos:visibility', hidden: this.window.element.hidden }, window.location.origin);
      }
    }).observe(this.window.element, { attributeFilter: ['hidden'] });

    // Chrome gestures (title-bar drag, resize grips): keep the frame inert so
    // the game document does not react to the gesture. Synthetic events are
    // ours (the raise dispatch below) and must not arm this.
    const chromeGesture = (event: Event): void => {
      if (!event.isTrusted) return;
      const target = event.target;
      if (target instanceof Node && this.window.body.contains(target)) return;
      this.frame.style.pointerEvents = 'none';
    };
    const gestureEnd = (): void => {
      this.frame.style.pointerEvents = '';
    };
    this.window.element.addEventListener('pointerdown', chromeGesture);
    this.window.element.addEventListener('pointerup', gestureEnd);
    this.window.element.addEventListener('pointercancel', gestureEnd);

    // Whenever the window element takes focus (launch, Alt-Tab, taskbar click,
    // the raise dispatch below), hand the keyboard to the game. Clicking inside
    // the frame never reaches this listener — iframe events stay inside — so
    // this never steals focus from a running game.
    this.window.element.addEventListener('focus', () => {
      const target = this.frame.contentWindow;
      if (target !== null) target.focus();
    });

    // Acks for host-bridge commands come back on this window. Only same-origin
    // acks count; a refused command (ok: false) is worth a diagnostic line.
    // Successful mute/unmute acks also mirror the game's mute state, so the
    // conditional mute/unmute below stays accurate (plan §4.2).
    window.addEventListener('message', (event) => {
      if (event.origin !== window.location.origin) return;
      const data: unknown = event.data;
      if (typeof data !== 'object' || data === null) return;
      const ack = data as { type?: unknown; command?: unknown; ok?: unknown; detail?: unknown };
      if (ack.type !== 'novaos:host-ack') return;
      if (ack.ok !== true) {
        console.warn(`tetris host-bridge refused "${String(ack.command)}": ${String(ack.detail)}`);
        return;
      }
      if (ack.command === 'mute') this.muted = true;
      if (ack.command === 'unmute') this.muted = false;
    });

    // The game document arrives asynchronously; wire the in-frame bridge once
    // it is there (same origin, so contentDocument is readable).
    frame.addEventListener('load', () => {
      const doc = frame.contentDocument;
      const target = frame.contentWindow;
      if (doc === null || target === null) return;
      this.loaded = true;

      // Sync the current visibility state (the window may have been restored
      // minimized while the document was loading). The game dedupes repeats.
      target.postMessage({ type: 'novaos:visibility', hidden: this.window.element.hidden }, window.location.origin);

      // Host commands that arrived while the document was loading (the
      // assistant can start Tetris and command it in the same breath) now
      // reach the game. sendHostCommand re-checks `loaded`, which is set.
      for (const pending of this.pendingHostCommands.splice(0)) {
        this.sendHostCommand(pending.command, pending.mode);
      }

      // A real click inside the frame raises the window: dispatch a synthetic
      // pointerdown on the window element, whose own listener runs the desktop
      // focus/raise hooks. Drag/resize listeners live on the bar and grips
      // (children), so they never see an event dispatched on the element; the
      // element's focus listener below hands keyboard focus straight back to
      // the frame, so nothing is stolen.
      doc.addEventListener('pointerdown', (event) => {
        if (!event.isTrusted) return;
        this.window.element.dispatchEvent(new PointerEvent('pointerdown'));
      });
      doc.addEventListener('keydown', (event) => {
        // Alt+Tab / Ctrl+` / Ctrl+Space belong to the desktop (its keyListener
        // lives on the parent document): window switching and the assistant
        // mic. Every other key — game keys and Escape — stays in the game.
        const desktopCombo =
          (event.altKey && event.key === 'Tab') ||
          (event.ctrlKey && event.key === '`') ||
          (event.ctrlKey && event.code === 'Space');
        if (!desktopCombo) return;
        event.preventDefault();
        document.dispatchEvent(new KeyboardEvent('keydown', {
          key: event.key,
          code: event.code,
          altKey: event.altKey,
          ctrlKey: event.ctrlKey,
          bubbles: true,
        }));
      });

      // If the window was focused while the document loaded (launch or
      // Alt-Tab during the wait), give the game the keyboard now.
      if (this.window.element.matches(':focus')) {
        target.focus();
      }
    });
  }

  /** AppGlue entry point: a lobby code forwarded by the worker's init args. */
  handle(payload: unknown): void {
    if (typeof payload !== 'object' || payload === null) return;
    const message = payload as { type?: unknown; code?: unknown };
    if (message.type !== 'lobby' || typeof message.code !== 'string') return;
    const code = normalizeLobbyCode(message.code);
    if (code === null) return;
    // Idempotent: the same code twice is a no-op, and once the game is live a
    // new code must not reload the frame (that would drop the session and the
    // game would treat a 'reload' navigation as "do not auto-join").
    if (this.loaded || this.lobbyCode === code) return;
    this.lobbyCode = code;
    this.frame.src = `${GAME_PATH}?lobby=${code}`;
  }

  /**
   * Post a host-bridge command (start/pause/resume/mute) to the game frame.
   * This is the channel the assistant drives the game through (phase 3); the
   * ack arrives back on this window as `novaos:host-ack`. Commands that
   * arrive before the game document is ready are queued and flushed on load;
   * mute/unmute are conditional on the mirrored state, so a redundant command
   * is a no-op instead of a toggle.
   */
  sendHostCommand(command: string, mode?: string): void {
    if ((command === 'mute' && this.muted) || (command === 'unmute' && !this.muted)) return;
    const target = this.frame.contentWindow;
    if (target === null || !this.loaded) {
      if (this.pendingHostCommands.length < 8) {
        this.pendingHostCommands.push(mode === undefined ? { command } : { command, mode });
      }
      return;
    }
    const payload: { type: string; command: string; mode?: string } = { type: 'novaos:host-command', command };
    if (mode !== undefined) payload.mode = mode;
    target.postMessage(payload, window.location.origin);
  }
}