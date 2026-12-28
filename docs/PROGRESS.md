# Progress

- Baseline `ee7faf9`: verify (162 tests) + build pass.
- `976d2f8` Setup: OpenCode integration scaffolding (Section A). Done.
- Preflight (Section B): done 2026-12-27. See docs/DECISIONS.md. Status: READY.
- PHASE 0: COMPLETE — stable z-order (zIndex ladder + `isolation: isolate` on the window layer, no re-append), manifest `defaultSize`/`singleInstance`, `ui.confirm` deadline exemption, new syscalls (`ui.apps`, `ui.windows`, `ui.window`, `ui.appearance`; `ui.open` extended), `window.novaos` dev/test bridge, Playwright config + smoke test. Verify 188 tests pass; build passes; e2e smoke passes (iframe JS state survives 10 focus switches). Phases 1–5: not started.

ACCEPTANCE: COMPLETE is not set.