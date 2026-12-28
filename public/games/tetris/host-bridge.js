// NovaOS host bridge for the vendored VibeTrisimo bundle.
//
// The desktop glue (src/apps/tetris/glue.ts) runs in the parent document and
// posts same-origin commands to this frame. This bridge is the only place the
// game's internals are touched from outside, so every command is validated,
// origin-checked, and answered with an ack the glue can surface to the user.
//
// Commands:
//   { command: 'start',  mode: 'marathon'|'sprint'|'ultra'|'zen' }
//   { command: 'pause' }        — idempotent; only pauses a running match
//   { command: 'resume' }       — idempotent; only unpauses a paused match
//   { command: 'mute' }         — toggles audio mute, reports the new state
//
// Acks: { type: 'novaos:host-ack', command, ok, detail? }

(() => {
  'use strict';

  const SOLO_MODES = ['marathon', 'sprint', 'ultra', 'zen'];

  function bot() {
    return window.VibeBot || null;
  }

  function audio() {
    return window.VibeAudio || null;
  }

  function gameStatus() {
    const b = bot();
    return b === null ? null : b.getStatus();
  }

  // The game binds pause to Escape (app.js BIND_DEFS). Its keydown handler
  // does not check isTrusted, so a synthetic KeyboardEvent reaches
  // togglePause() the same way a real key press does.
  function sendPauseKey() {
    document.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', bubbles: true }));
  }

  function handle(command, payload) {
    if (command === 'start') {
      const b = bot();
      if (b === null) return { ok: false, detail: 'game_not_ready' };
      const mode = typeof payload.mode === 'string' ? payload.mode : '';
      if (SOLO_MODES.indexOf(mode) === -1) return { ok: false, detail: 'unknown_mode' };
      b.solo(mode);
      return { ok: true, detail: mode };
    }
    if (command === 'pause') {
      const status = gameStatus();
      if (status === null) return { ok: false, detail: 'game_not_ready' };
      if (status.paused) return { ok: true, detail: 'already_paused' };
      if (status.phase !== 'playing' || status.ended) return { ok: false, detail: 'not_playing' };
      sendPauseKey();
      const after = gameStatus();
      return { ok: after !== null && after.paused, detail: after === null ? 'game_not_ready' : (after.paused ? 'paused' : 'pause_ignored') };
    }
    if (command === 'resume') {
      const status = gameStatus();
      if (status === null) return { ok: false, detail: 'game_not_ready' };
      if (!status.paused) return { ok: true, detail: 'not_paused' };
      sendPauseKey();
      const after = gameStatus();
      return { ok: after !== null && !after.paused, detail: after === null ? 'game_not_ready' : (after.paused ? 'resume_ignored' : 'resumed') };
    }
    if (command === 'mute') {
      const a = audio();
      if (a === null) return { ok: false, detail: 'audio_not_ready' };
      a.toggleMute();
      return { ok: true, detail: a.isMuted() ? 'muted' : 'unmuted' };
    }
    return { ok: false, detail: 'unknown_command' };
  }

  window.addEventListener('message', event => {
    // Same-origin only, and only from the parent frame (the desktop glue).
    if (event.origin !== location.origin) return;
    if (window.parent === window) return;
    if (event.source !== window.parent) return;
    const data = event.data;
    if (data === null || typeof data !== 'object' || data.type !== 'novaos:host-command') return;
    const result = handle(String(data.command || ''), data);
    try {
      event.source.postMessage({ type: 'novaos:host-ack', command: String(data.command || ''), ok: result.ok, detail: result.detail }, event.origin);
    } catch (_) {
      // The parent went away mid-command; nothing to report to.
    }
  });
})();
