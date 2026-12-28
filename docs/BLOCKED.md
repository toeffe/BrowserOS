# Blocked

Items that could not be completed in this run. Nothing listed here may be
reported as passed; `docs/PROGRESS.md` keeps them out of the Done-when claims.

## 1. Relay-only multiplayer through `turn.t-tek.dev` (Phase 1, §1.9)

- **Status:** blocked — known-false assumption, pre-resolved by the owner in
  `docs/DECISIONS.md` (decision 3): keep the patch, mark relay-dependent
  multiplayer tests blocked, never report them as passed.
- **Fact:** `turn.t-tek.dev` resolves (A → 92.5.51.80) but its TLS certificate
  is **expired**, so `turns:turn.t-tek.dev:443` cannot complete its TLS
  handshake.
- **Kept:** the Phase 1 patch in `public/games/tetris/app.js` — `PEER_CONFIG`
  points at `turns:turn.t-tek.dev:443?transport=tcp` as the last ICE entry,
  and no `toeffe.uk` address remains anywhere under `public/`.
- **What was verified instead:** the two-context host/join/play/rematch e2e
  (`e2e/tetris.spec.ts`) passes via the reachable STUN/TURN at
  `92.5.51.80:3478` plus the PeerJS cloud signalling path — multiplayer works
  on this network, but **not** through the `turn.t-tek.dev` relay.
- **What stays blocked:** a relay-only connection (TURN forced through
  `turn.t-tek.dev`) and every test that depends on that host.
- **Unblock:** the owner renews the certificate for `turn.t-tek.dev`; then
  re-run the multiplayer e2e with a relay-forced config and move this item.

## 2. Tetris Close → other-player disconnect + host succession (Phase 1, §1.7–1.8)

- **Status:** blocked per the `docs/DECISIONS.md` fallback ("keep the
  iframe-removal behaviour; write the tests, mark them blocked, continue").
- **Kept:** Close removes the window's iframe, which stops the game's audio
  and peer connections. The e2e asserts the removal itself (window and iframe
  gone after the Close button).
- **What stays blocked:** verifying that *other* players see a normal
  disconnect and that host succession still works — that needs a three-party
  match over the blocked relay path from item 1.
- **Unblock:** same certificate renewal as item 1.