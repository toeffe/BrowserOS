# Manual tests

Checks an automated run cannot perform (docs/INTEGRATION_PLAN.md §5.6). Every
item starts **unchecked**; the owner completes them and ticks the box with a
date and the result. A check that cannot pass stays unchecked and is reported
as NOT TESTED — never passed (plan §5.5).

Environment for all checks: `npm run build && npm run preview` (production
build, COOP/COEP headers), or the live deploy at https://os.t-tek.dev/.

## 1. Real microphone in a noisy room

- [ ] Open the assistant (taskbar mic button or Ctrl+Space), load a model,
      start listening in a room with normal background noise (TV, traffic).
      **Expected:** speech is transcribed accurately enough to drive the typed
      commands; pure noise produces no spurious tool calls; the hush words
      ("shush", "stop talking") abort a running reply.

## 2. Echo on speakers and headphones

- [ ] Speak with replies on **speakers** at medium volume.
      **Expected:** the echo guard prevents the assistant from transcribing
      its own reply and re-entering a loop; the mic does not stay "hot" after
      speech ends.
- [ ] Repeat with **headphones**.
      **Expected:** clean transcription, no self-triggering.

## 3. Both voices

- [ ] Settings → assistant → voice: select the **English** voice and speak a
      sentence. **Expected:** natural English prosody (Paradee EN).
- [ ] Select the **Danish** voice and speak a Danish sentence (e.g. "Hej med
      dig"). **Expected:** intelligible Danish (Paradee DA), correct stress.

## 4. Real Safari (macOS and iOS)

- [ ] On **macOS Safari** (latest): load the site. **Expected:** desktop boots,
      one app launches, no blank windows; note any WebGPU/WASM warning.
- [ ] On **iOS Safari** (iPhone, latest): load the site. **Expected:** the
      desktop renders at phone size; the taskbar and windows are usable by
      touch; the assistant panel fits the screen.
- **Note:** Playwright's WebKit (CI) is a stand-in only — real Safari checks
      of cross-origin isolation, OPFS and audio must be done here.

## 5. Real Android phone

- [ ] On a mid-range **Android** device (Chrome, latest): load the site.
      **Expected:** desktop boots, touch targets are large enough, the 390 px
      layout holds (no horizontal scroll), an app opens and closes by touch.

## 6. Two players on different networks

- [ ] Two devices on **different networks** (e.g. one on Wi-Fi, one on mobile
      data, both behind NAT): host from one, join with the room code from the
      other. **Expected:** connection succeeds via STUN/TURN; both rosters
      show 2 players; a game runs.
- **Blocked sub-item:** relay-only via `turn.t-tek.dev` cannot be tested until
      the owner renews its TLS certificate (docs/BLOCKED.md item 1). If the
      connection only works while the TURN cert is expired, that specific path
      stays unchecked.

## 7. Low-RAM machine

- [ ] On a machine with **≤ 4 GB** available RAM: boot the desktop, load
      MiniMind-3 (~70 MB GGUF, Q8). **Expected:** the model loads, generates,
      and the OS stays responsive; Settings storage info reports sane usage.
- [ ] If the model fails to load, note the error and the available RAM — this
      is a data point for the model-choice decision, not a silent failure.

---

Completed by: ______________________  Date: ____________
