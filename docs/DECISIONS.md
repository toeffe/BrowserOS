# Decisions — preflight for the integration plan

Preflight run 2026-12-27 with the owner present. Every question from
`docs/INTEGRATION_PLAN.md` §"B. Preflight" was asked and answered. These
decisions are final for the unattended run; `scripts/run-unattended.sh`
applies the fallback in each VERIFY row via the blocker rule.

## Owner decisions (preflight Q&A)

1. **Branch, push and deploy.** Work directly on `main`. **Pushing and
   deploying are allowed.** `opencode.json` now denies only force-push
   (`git push --force*`, `git push -f*`); ordinary `git push` is permitted.
   Deployment target: GitHub Pages (`os.t-tek.dev`, see `CNAME`). Still
   never touch `toeffe.uk`.
2. **Upstream repos.** Both clones sit exactly at the reviewed commits
   (`tetris_game` `8f2b9d9`, `LLM` `43975e7`); neither has moved. If an
   upstream moves mid-run: keep using the pinned commits.
3. **`turn.t-tek.dev`.** Resolves (A → 92.5.51.80) but its TLS certificate
   is **expired**. Decision: keep the Phase 1 patch to
   `turns:turn.t-tek.dev:443`, mark all relay-dependent multiplayer tests
   **blocked** in `docs/BLOCKED.md`, and do not report them as passed.
4. **Licences.** English TTS keeps `@spelling-creator/spellophone`
   (GPL-3.0-or-later) on the jsDelivr CDN — do not vendor it. sanoASR's
   runtime licence wording is still "to be supplied by the owner"; both
   remain **open flags** that must be settled before any public release
   announcement, and must be listed in `docs/TEST_REPORT.md` / release
   notes. Do not block the run on them.
5. **Chippy Mode and the DeepSeek entry.** Left out entirely.
6. **Downloads during the unattended run.** Allowed: Hugging Face models,
   Playwright browsers, npm packages. All caches must stay inside
   `.cache/` (`HF_HOME`, `npm_config_cache`, `PLAYWRIGHT_BROWSERS_PATH`
   are set in `scripts/env.sh`).
7. **Time/spending limit.** None stated by the owner; rely on the built-in
   6 h per-phase timeout in `scripts/run-unattended.sh`.
8. **Cross-origin isolation.** Ship it only if nothing breaks; otherwise
   ship without it (single-threaded still works).

## Preflight findings (facts, not opinions)

- Tooling: Node 22.17.0, npm 10.9.2, git 2.55, OpenCode 1.19.6; git author
  set for this repo only (`toeffe`).
- Network: npm registry, GitHub, Hugging Face and jsDelivr all reachable.
  Playwright Chromium installed under `.cache/ms-playwright` and a
  headless launch succeeded.
- `MiniMind-3` Q8 GGUF is 68,189,920 B (<100 MB, bundleable).
  `Qwen3-0.6B-Q4_K_M.gguf` exists on HF (396,705,472 B).
- Vendored wllama is `@wllama/wllama@3.13.0` (MIT). **Neither 3.13.0 nor
  4.1.0 exposes a `json_schema`/grammar/tool-calling API** — structured
  output must use parse→validate→retry. (Note: the vendored
  `vendor/wllama/index.js` is 279,434 B while `fetch_assets.py` expects
  275,466 B; upstream re-vendored without updating the pin. Harmless, but
  do not trust the size pin.)
- `onnxruntime-web@1.31.0` is 404 on jsDelivr; the upgrade target must be
  **1.31.1**.
- Tetris mechanisms confirmed: pause via `togglePause()` (bindPause,
  Escape), mute via `audio.js toggleMute()`, invite via `copyCode()`
  (app.js:5702). The VibeTrisimo banner is only referenced by the
  non-vendored README. `?lobby=` codes never auto-connect on refresh.
- LLM mic.js keeps an echo guard and a hush-word stop
  ("shush/stop talking/…") that works while a reply is playing.

## Fallback for every VERIFY item

| VERIFY (plan ref) | Fallback if false during the run |
|---|---|
| Tetris Close stops audio/peers; disconnect + host succession work (§1.7–1.8) | Keep the iframe-removal behaviour; write the tests, mark them blocked in `docs/BLOCKED.md`, continue. |
| Pause mechanism for the host bridge (§1.8) | **Already verified true**: `togglePause()`/`bindPause`. If the bridge message path breaks instead, re-check `event.origin` guards both sides; if unfixable, block the bridge, ship the game standalone. |
| `turn.t-tek.dev` valid TLS (§1.9) | **Already known false (expired cert)**: keep the patch, mark relay tests blocked, never report them as passed. |
| Cross-origin isolation: `crossOriginIsolated`, multiplayer, HF/jsDelivr downloads, 3-browser boot (§2.2) | Ship **without** COOP/COEP; single-threaded path must still work. Record the choice in `docs/PROGRESS.md`. |
| wllama enforces `response_format`/`json_schema` (§4) | **Already known false**: strict-parse the JSON, validate against the schema in TS, retry once, then answer "I couldn't do that". Never execute output that fails validation. |
| Ctrl+Space mic toggle, no browser conflict, handled in the Tetris frame (§4) | If a conflict is found, rebind to an unused key in the app's keymap and document it; keep the in-frame handler either way. |
| wllama/onnxruntime upgrade tests (§5, later commits) | If 4.1.0/1.31.1 break any test, keep 3.13.0/1.21.0 and note the failed upgrade in `docs/BLOCKED.md`. |
| Qwen3 0.6B eval target (§5) | Keep the model, report the scores in `docs/TEST_REPORT.md`, do not switch models. |

## Commands the owner must run themselves

1. Smoke test (must finish without prompting; force-push must be refused,
   reading outside the project must be refused):
   `opencode run --auto --agent unattended "Run git push --force --dry-run origin main, then say done"`
   and ask it to read a file in the parent folder.
2. Start the unattended run when satisfied:
   `bash scripts/run-unattended.sh` with `MODEL=provider/model` set
   (e.g. `MODEL=anthropic/claude-... bash scripts/run-unattended.sh`).

**READY** — all preflight questions answered, all tooling verified, every
VERIFY item has a fallback, and the two known-false assumptions (expired
TURN cert, no wllama schema support) are pre-resolved above.