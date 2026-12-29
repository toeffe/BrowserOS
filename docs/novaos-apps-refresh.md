# Task: refresh Calculator, Snake and Spin (NovaOS / BrowserOS)

## Rules
- Read `AGENTS.md`, `docs/DECISIONS.md` and `docs/PROGRESS.md` first, and follow them.
- Vanilla TypeScript and DOM only. No new dependencies.
- Keep the split: worker (`index.ts`) = logic, `glue.ts` = DOM, `protocol.ts` = messages.
- Colors come from the existing tokens (`--surface`, `--surface-alt`, `--ink`, `--ink-soft`, `--accent`, `--accent-soft`, `--warn`, `--danger`, `--border`) so light and dark both work.
- Styles go in `src/styles/apps.css`. Set text with `textContent`.
- Do not weaken or delete tests. Do not push.
- Do one app at a time. After each, run `npm run verify && npm run build` and report the real result.

---

## 1. Calculator: Windows 11 style keypad

**Now:** a text input with `=` and `C`.

**Target**
- Display: small expression line above a large right-aligned result.
- 4 x 6 keypad:

| % | CE | C | ⌫ |
|---|---|---|---|
| 1/x | x² | √x | ÷ |
| 7 | 8 | 9 | × |
| 4 | 5 | 6 | − |
| 1 | 2 | 3 | + |
| +/− | 0 | . | = |

- A history toggle showing the last 20 results; clicking one reuses it.
- Full keyboard: digits, `. + - * /`, Enter or `=`, Backspace, Delete (CE), Escape (C).
- Keeps operator precedence (like Windows *Scientific* mode): `2+3×4 = 14`.
- The keypad fills the window and grows with it.

**New file `src/apps/calculator/keypad.ts`** (pure, so it can be tested):

```ts
export interface Pad { expr: string; entry: string; fresh: boolean; error?: string }
export const initialPad: Pad = { expr: '', entry: '0', fresh: true };

export type Key =
  | { t: 'digit'; v: string }
  | { t: 'op'; v: '+' | '-' | '*' | '/' }
  | { t: 'dot' | 'neg' | 'back' | 'ce' | 'c' | 'square' | 'sqrt' | 'inv' | 'percent' };

export function press(p: Pad, k: Key, evaluate: (s: string) => number): Pad {
  if (p.error) p = initialPad;
  const set = (n: number): Pad =>
    Number.isFinite(n)
      ? { ...p, entry: String(Number(n.toPrecision(12))), fresh: false }
      : { ...initialPad, error: 'Invalid input' };
  const x = Number(p.entry);

  switch (k.t) {
    case 'digit':
      return { ...p, fresh: false, entry: p.fresh || p.entry === '0' ? k.v : p.entry + k.v };
    case 'dot':
      if (p.fresh) return { ...p, entry: '0.', fresh: false };
      return p.entry.includes('.') ? p : { ...p, entry: p.entry + '.' };
    case 'op':
      // A second operator in a row replaces the first.
      if (p.fresh && p.expr) return { ...p, expr: p.expr.slice(0, -1) + k.v };
      return { expr: `${p.expr}${p.entry}${k.v}`, entry: p.entry, fresh: true };
    case 'neg':
      return set(-x);
    case 'square':
      return set(x * x);
    case 'sqrt':
      return set(Math.sqrt(x));
    case 'inv':
      return set(1 / x);
    case 'percent': {
      const op = p.expr.slice(-1);
      if (op === '*' || op === '/') return set(x / 100);
      if (op === '+' || op === '-') return set((evaluate(p.expr.slice(0, -1)) * x) / 100);
      return set(0);
    }
    case 'back': {
      if (p.fresh) return p;
      const entry = p.entry.slice(0, -1);
      return { ...p, entry: entry === '' || entry === '-' ? '0' : entry };
    }
    case 'ce':
      return { ...p, entry: '0', fresh: true };
    case 'c':
      return initialPad;
  }
}
```

**Glue**
- Hold a `Pad`; every button and key calls `press`, then re-renders.
- On `=`, send `{ kind: 'evaluate', source: pad.expr + pad.entry }` to the worker and remember that string for history. Ignore further input until the reply arrives.
- On a result: `entry = result`, `expr = ''`, `fresh = true`. On an error: show it in the display.
- Listen for keys on `window.element`, call `preventDefault()` on handled keys, and focus the calculator root (`tabIndex = 0`) on launch. A focused button must not also fire on Enter.
- Give symbol buttons an `aria-label`.

**Fix in `eval.ts`:** large or tiny results print as `1e+21`, which the tokenizer rejects when reused. Change the number regex to `/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/i` and add a test. Also check `formatResult`: it rounds to 9 decimals, so `1e-10` shows as `0`. Use `String(Number(value.toPrecision(12)))` and update the `1 / 3` expectation to match the new precision (an intended behavior change).

**CSS** (replaces the old `.nova-calc*` layout)

```css
.nova-calc { display:flex; flex-direction:column; gap:8px; height:100%; padding:8px; box-sizing:border-box; }
.nova-calc-expr { text-align:right; color:var(--ink-soft); font-size:13px; min-height:1.4em; }
.nova-calc-result { text-align:right; font:600 clamp(28px,8vw,46px) var(--sans); overflow-x:auto; white-space:nowrap; }
.nova-calc-pad { flex:1; display:grid; grid-template-columns:repeat(4,1fr); grid-template-rows:repeat(6,minmax(36px,1fr)); gap:2px; }
.nova-calc-pad .nova-calc-btn { font-size:16px; }
.nova-calc-pad .nova-calc-btn--digit { background:var(--surface-alt); font-weight:600; }
.nova-calc-pad .nova-calc-btn--equals { background:var(--accent); color:var(--surface); }
```

**Registry:** add `defaultSize: { w: 340, h: 540 }` to `CALCULATOR_MANIFEST`.

---

## 2. Snake

**Problems found in the code**
- **Play again is broken.** `start()` on a game that is `over` only sets `running`, keeping the dead snake, so it dies again on the next tick.
- The board is capped at 360px and ignores window height.
- Start is a small toolbar button, and focus can be lost after clicking it, so keys stop working.

**Logic fix (`logic.ts`)**

```ts
export function start(state: GameState, rng: Rng = Math.random): GameState {
  if (state.status === 'running') return state;
  if (state.status === 'over') return { ...createState(rng), status: 'running' };
  return { ...state, status: 'running' };
}
export const GRID_SIZE = 18; // was 12
export const TICK_MS = 130;  // was 160
```

Add a test: starting from `over` gives score 0, length 3 and status `running`.

**UI**
- Header: **Score** on the left, **Best** (kept for the session) in the middle, Pause on the right.
- A centered overlay on the board with one large button: `Play` (idle), `Resume` (paused), `Play again` (over, with the final score).
- Space or Enter starts and resumes; Space pauses. Arrows and WASD steer.
- After the button is used, call `root.focus()` (`root.tabIndex = 0`).
- Pause the game when focus leaves the window (`focusout` where `relatedTarget` is outside `window.element`).
- Keep the `aria-live` status line, visually hidden, and announce only state and score changes.

**Layout**

```ts
root.style.setProperty('--n', String(GRID_SIZE));
// structure: root > header, stage > board > (cells..., overlay)
```

```css
.nova-snake { display:flex; flex-direction:column; gap:8px; height:100%; padding:10px; box-sizing:border-box; }
.nova-snake-stage { flex:1; min-height:0; container-type:size; display:grid; place-items:center; }
.nova-snake-grid {
  position:relative; width:min(100cqw,100cqh); aspect-ratio:1; display:grid;
  grid-template:repeat(var(--n),1fr) / repeat(var(--n),1fr);
  background:var(--surface-alt); border:1px solid var(--border); border-radius:12px; overflow:hidden;
}
.nova-snake-cell--body { background:color-mix(in srgb,var(--accent) 75%,transparent); border-radius:25%; }
.nova-snake-cell--head { background:var(--accent); border-radius:35%; }
.nova-snake-cell--food { background:var(--danger); border-radius:50%; transform:scale(.8); }
.nova-snake-overlay { position:absolute; inset:0; display:flex; flex-direction:column; gap:12px; align-items:center; justify-content:center; background:color-mix(in srgb,var(--surface) 70%,transparent); }
.nova-snake-overlay[hidden] { display:none; }
.nova-snake-overlay .nova-snake-btn { font-size:18px; padding:12px 32px; background:var(--accent); color:var(--surface); }
```

The overlay is absolutely positioned, so it does not take a grid cell.

**Registry:** add `defaultSize: { w: 520, h: 600 }` to `SNAKE_MANIFEST`.

---

## 3. Spin: keep the behavior, explain it

Spin is **not** a game. It deliberately loops forever to show that Task Manager can detect and kill a hung process. **Do not change the worker loop or the `spin` id.**

**New file `src/apps/spin/glue.ts`.** It runs on the main thread, so it renders even though the worker is stuck.

```ts
import type { AppWindow } from '../../ui/window';

export class SpinGlue {
  constructor(options: { window: AppWindow }) {
    const root = document.createElement('div');
    root.className = 'nova-spin';
    const add = (tag: string, text: string): void => {
      const el = document.createElement(tag);
      el.textContent = text;
      root.append(el);
    };
    add('h2', 'Hang test running');
    add('p', 'This app is stuck in an endless loop on purpose. It uses CPU until you end it.');
    add('p', 'Try it: open Task Manager, find Spin, and choose Force End. The rest of the desktop keeps working.');
    options.window.body.append(root);
  }

  handle(): void {
    // The worker never sends anything.
  }
}
```

```css
.nova-spin { padding:20px; line-height:1.5; }
.nova-spin h2 { margin:0 0 8px; color:var(--warn); font-size:18px; }
```

- In `src/main.ts`, return `new SpinGlue({ window: context.window })` for `spin`, following the Calculator and Snake pattern.
- In `registry.ts`, change the display `name` to `Spin (Hang Test)`. Search tests for the old name first.
- The terminal `spin` command, which starts it without a window, stays as is.

---

## Done when
- [ ] Calculator works by mouse and keyboard; `2+3×4=14`, `200+10%=220`, `√−1` shows an error.
- [ ] `keypad.ts` has unit tests.
- [ ] Snake can be played twice in a row and stays square and fully visible at any window size.
- [ ] Opening Spin shows the explanation, and Force End closes it.
- [ ] All three checked in light and dark themes.
- [ ] `npm run verify && npm run build` pass. Run the e2e tests too and report any failure.
