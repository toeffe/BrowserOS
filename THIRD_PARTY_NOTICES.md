# Third-party notices

NovaOS has **zero npm runtime dependencies**; everything below is either
vendored into the repo (hash-verified by `npm run vendor`, pinned commits in
`docs/DECISIONS.md`) or loaded from a CDN at runtime by vendored code.

## Vendored engine and game code

| Component | Where | Source & pin | Licence |
|---|---|---|---|
| wllama (LLM inference, WASM) | `src/vendor/wllama/index.js`, `src/vendor/wllama/LICENCE`, `public/vendor/wllama.wasm` | npm `@wllama/wllama@4.1.0` (sha512-verified tarball) | MIT |
| sanoASR engine + ratna wasm glue | `src/vendor/sanoasr/` (worker.js, engine.js, models.js, wasm/*.mjs), `public/vendor/sanoasr/` | `toeffe/LLM` @ `43975e7` | **open flag** — runtime licence wording to be supplied by the owner; shipped stdlib notices (Emscripten MIT / UIUC-NCSA) in `src/vendor/sanoasr/THIRD_PARTY_NOTICES.md`. No proprietary weights bundled. |
| sanoASR model weights | `public/models/asr/models/*.rtw`, `models.json` | `toeffe/LLM` @ `43975e7`, cross-checked against the upstream manifest | same open flag as the engine above |
| Paradee English TTS bridge | `src/vendor/speech/tts.js`, `src/vendor/speech/misaki.js` | `toeffe/LLM` @ `43975e7` (onnxruntime-web import bumped 1.21.0 → 1.31.1) | per upstream notices |
| Paradee Danish TTS | `src/vendor/speech/danish/`, `public/models/tts-da/` | `toeffe/LLM` @ `43975e7` | per upstream notices |
| MiniMind-3 Q8 model weights | `public/models/llm/minimind-3.q8.gguf` | `toeffe/LLM` @ `43975e7` (68,189,920 B, sha256-pinned) | per the upstream MiniMind project |
| Tetris game | `public/games/tetris/` | `toeffe/tetris_game` @ `8f2b9d9` (line-level patches: PEER_CONFIG TURN entry, host bridge) | MIT (`public/games/tetris/LICENSE`) |
| PeerJS (WebRTC signalling) | `public/games/tetris/peerjs.min.js` | minified build vendored with the game | MIT |

## Loaded from a CDN at runtime (not vendored)

| Component | Where | Licence |
|---|---|---|
| onnxruntime-web **1.31.1** | jsDelivr, imported by the vendored TTS code (paths patched by `npm run vendor`) | MIT |
| `@spelling-creator/spellophone` (English TTS voice) | jsDelivr | **GPL-3.0-or-later** — kept on the CDN by owner decision (`docs/DECISIONS.md` #4); **open flag** to be settled before any public release announcement |

## Downloaded at runtime, never bundled

| Component | Purpose |
|---|---|
| Qwen3-0.6B GGUF (Hugging Face) | agent-eval candidate model only (`scripts/eval-agent`); cached under `.cache/`, never shipped in `dist/` |

## Dev dependencies

All `package.json` devDependencies (Vite, TypeScript, Vitest, Playwright,
ESLint, `@vitest/coverage-v8`) are build/test tooling only and never ship in
the production build.
