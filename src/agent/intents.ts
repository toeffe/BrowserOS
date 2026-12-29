// The deterministic intent parser — the first stage of NovaOS command handling
// (docs/INTEGRATION_PLAN.md §4.1). Small local models are unreliable at
// choosing tools, so a fixed set of utterance shapes is parsed here, with no
// model loaded, before the LLM fallback ever runs. The parser is pure and
// stateless: it strips the punctuation ASR cleanup adds, ignores case and
// polite filler, and returns typed intents with names still raw — resolving
// "the note" to a path or "files" to a pid needs the process table and the
// agent's turn state, so that happens in tools.ts.
//
// Anything that matches nothing returns null and falls through to the LLM
// fallback (agent.ts), the only path that can answer open-ended questions.

/** Window actions the `window` intent can carry (same names as ui.window). */
export type WindowAction = 'focus' | 'minimize' | 'maximize' | 'restore' | 'close' | 'snapLeft' | 'snapRight';

/** Tetris host-bridge commands; `unmute` maps to a conditional `mute` toggle. */
export type TetrisCommand = 'start' | 'pause' | 'resume' | 'mute' | 'unmute';

/** The theme modes the `set_theme` intent can carry. */
export type ThemeChoice = 'system' | 'light' | 'dark';

/** One parsed command. Names stay raw text; tools.ts resolves them. */
export type Intent =
  | { tool: 'open_anything'; target: string }
  | { tool: 'list_apps' }
  | { tool: 'window'; target: string; action: WindowAction }
  | { tool: 'list_files'; path?: string }
  | { tool: 'read_file'; target: string }
  | { tool: 'find_file'; name: string; in?: string }
  | { tool: 'make_dir'; name: string; in?: string }
  | { tool: 'create_file'; name: string; content?: string }
  | { tool: 'overwrite_file'; target: string; content: string }
  | { tool: 'append_file'; target: string; content: string }
  | { tool: 'move'; from: string; to: string }
  | { tool: 'copy'; from: string; to: string }
  | { tool: 'trash'; target: string }
  | { tool: 'set_theme'; theme: ThemeChoice }
  | { tool: 'set_wallpaper'; name: string }
  | { tool: 'processes' }
  | { tool: 'kill_process'; target: string }
  | { tool: 'calculate'; expr: string }
  | { tool: 'tetris'; command: TetrisCommand; mode?: string }
  | { tool: 'hush' };

/**
 * Spoken aliases per installed app id. The parser uses this for the bare-name
 * fallback ("calculator" alone); tools.ts validates every alias against the
 * live `ui.apps` list before opening, so a removed app never launches.
 */
export const APP_ALIASES: Readonly<Record<string, readonly string[]>> = {
  assistant: ['assistant', 'nova assistant', 'ai assistant'],
  calculator: ['calculator', 'calc'],
  editor: ['text editor', 'editor', 'notes editor'],
  files: ['files', 'file manager', 'file browser', 'file explorer', 'explorer'],
  imageviewer: ['image viewer', 'photo viewer', 'pictures'],
  settings: ['settings', 'preferences', 'control panel'],
  snake: ['snake'],
  spin: ['spin'],
  taskmanager: ['task manager', 'tasks', 'process manager'],
  terminal: ['terminal', 'shell', 'console', 'command prompt'],
  tetris: ['tetris', 'vibetrisimo'],
};

/** Curly quotes ASR and keyboards produce, folded to straight quotes. */
const QUOTES = /[\u2018\u2019\u201C\u201D]/g;

/** Polite lead-ins stripped (repeatedly) before matching. */
const LEAD_FILLER: readonly RegExp[] = [
  /^(?:hey|hi|ok|okay|please|assistant|nova|hello)[\s,]+/,
  /^(?:can|could|would)\s+you\s+(?:please\s+|kindly\s+)?/,
  /^(?:i\s+)?(?:want|need)\s+(?:you\s+to\s+|to\s+)?/,
  /^i\s+(?:would|'d)\s+like\s+(?:you\s+to\s+)?/,
  /^go\s+ahead\s+and\s+/,
  /^kindly\s+/,
  /^just\s+/,
  /^for\s+me\s*/,
];

/** Trailing polite noise, stripped after the lead-ins. */
const TAIL_FILLER = /\s+(?:please|thanks|thank\s+you)\s*$/;

/** Normalise one utterance: lowercase, de-quote, drop filler and noise. */
function normalize(raw: string): string {
  let text = raw.toLowerCase().replace(QUOTES, '"').replace(/\s+/g, ' ').trim();
  for (let pass = 0; pass < 4; pass += 1) {
    const before = text;
    for (const filler of LEAD_FILLER) text = text.replace(filler, '');
    text = text.replace(TAIL_FILLER, '');
    text = text.replace(/[.!?\s,]+$/g, '');
    if (text === before) break;
  }
  return text.trim();
}

/** Strip wrapping double quotes ("buy milk" -> buy milk). */
function unquote(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Collapse internal whitespace, drop a leading article ("the note" -> "note")
 * and unwrapping quotes; for captured names. The article strip is what lets
 * "what's in the documents folder" resolve to the documents folder.
 */
function cleanName(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  const withoutArticle = collapsed.replace(/^(?:the|my|a|an)\s+/, '');
  return unquote(withoutArticle === '' ? collapsed : withoutArticle);
}

// ------------------------------------------------------------------ calculate

// The longest alternative must come first: "what is the result of ..." would
// otherwise be captured by the "what is" branch with "the result of ..." left
// inside the expression, which then fails the math check.
const CALC_LEAD =
  /^(?:what\s+is\s+the\s+result\s+of|what(?:'s| is)|whats|calculate|compute|evaluate|eval|how\s+much\s+is)\s+(.+)$/;

/** A bare expression: digits and math symbols only (the x in "17 x 23" folds later). */
const BARE_EXPR = /^[0-9+\-*/^%().\sx]+$/;

/** Spoken operators that mark an otherwise-letter-only expression as math. */
const BARE_MATH_RE =
  /\b(?:to the power of|the power of|raised to|multiplied by|divided by|added to|subtracted by|modulo|mod|plus|minus|times|squared|cubed)\b/;

/** Spoken math -> symbols. Order matters (longer phrases first). */
const MATH_WORDS: readonly (readonly [RegExp, string])[] = [
  [/\bto the power of\b/g, '^'],
  [/\bthe power of\b/g, '^'],
  [/\braised to\b/g, '^'],
  [/\bmultiplied by\b/g, '*'],
  [/\btimes\b/g, '*'],
  [/\bdivided by\b/g, '/'],
  [/\bplus\b/g, '+'],
  [/\badded to\b/g, '+'],
  [/\bminus\b/g, '-'],
  [/\bsubtracted by\b/g, '-'],
  [/\bmod(?:ulo)?\b/g, '%'],
  [/\bsquared\b/g, '^2'],
  [/\bcubed\b/g, '^3'],
];

/** True when the text can only be a math expression: digits + symbols + an operator. */
function isMathExpr(text: string): boolean {
  if (!BARE_EXPR.test(text)) return false;
  if (!/[0-9]/.test(text)) return false;
  return /[+\-*/^%]/.test(text);
}

function tryCalculate(text: string): Intent | null {
  let expr: string | null = null;
  const lead = text.match(CALC_LEAD);
  if (lead !== null) {
    expr = lead[1] ?? '';
  } else if (BARE_EXPR.test(text)) {
    // "2 + 2", "17 x 23" — the final isMathExpr check rejects anything that
    // does not end up with an operator (a bare number, a lone variable).
    expr = text;
  } else if (BARE_MATH_RE.test(text) && /^[a-z0-9+\-*/^%().\s]+$/i.test(text) && /\d/.test(text)) {
    // "100 divided by 4", "5 squared" — spoken words, but nothing but math
    // words, digits and symbols, with at least one digit.
    expr = text;
  }
  if (expr === null) return null;
  let converted = expr.toLowerCase();
  for (const [pattern, symbol] of MATH_WORDS) converted = converted.replace(pattern, symbol);
  // "17 x 23" — an x between digits is multiplication.
  converted = converted.replace(/(\d)\s*x\s*(\d)/g, '$1*$2');
  converted = converted.replace(/\s+(?:equals?|that|please)$/g, '').replace(/[?!.,]+$/g, '').trim();
  // Tighten: the calculator tokenizer ignores whitespace, and a tight string
  // keeps the intent output stable ("5 ^2" and "5^2" are the same expression).
  converted = converted.replace(/\s+/g, '');
  if (!isMathExpr(converted)) return null;
  return { tool: 'calculate', expr: converted };
}

// --------------------------------------------------------------------- tetris

const TETRIS_RE = /\b(?:tetris|vibetrisimo|the game|a game|this game|blocks)\b/;
// Capture group: tryTetris reads the matched mode out of match[1].
const TETRIS_MODE_RE = /\b(sprint|marathon|ultra|zen)\b/;

function tryTetris(text: string): Intent | null {
  if (!TETRIS_RE.test(text)) return null;
  if (/\b(?:pause|paused)\b/.test(text)) return { tool: 'tetris', command: 'pause' };
  if (/\b(?:resume|unpause|continue)\b/.test(text)) return { tool: 'tetris', command: 'resume' };
  if (/\b(?:unmute|sound\s+on|audio\s+on)\b/.test(text)) return { tool: 'tetris', command: 'unmute' };
  if (/\b(?:mute|sound\s+off|audio\s+off)\b/.test(text)) return { tool: 'tetris', command: 'mute' };
  const starts = /\b(?:start|play|begin|launch|open|new)\b/.test(text) || TETRIS_MODE_RE.test(text);
  if (!starts) return null;
  const mode = text.match(TETRIS_MODE_RE)?.[1] ?? 'marathon';
  return { tool: 'tetris', command: 'start', mode };
}

// ----------------------------------------------------------------------- hush

/** The typed twin of the mic's hush regex (upstream mic.js). */
const HUSH_RE =
  /^(?:(?:stop|shut|be)\s+(?:talking|speaking|it|up|quiet)|stop\s+that|shush|shh+|hush|quiet|silence|enough|that'?s\s+enough|stop)$/;

// -------------------------------------------------------------------- window

/** "snap files to the left" — checked before the file-move pattern. */
const SNAP_RE =
  /\b(?:snap|move|put|place|send|shift|drag)\b\s+(?:the\s+|my\s+)?(.+?)\s*(?:\s+(?:window|app))?\s*\bto\s+the\s+(left|right)\b/;

const WINDOW_VERBS: readonly (readonly [RegExp, WindowAction])[] = [
  [/\b(?:minimize|minimise|hide)\s+(?:the\s+|my\s+)?(.+?)(?:\s+(?:window|app))?$/, 'minimize'],
  [/\bmaximi[sz]e\s+(?:the\s+|my\s+)?(.+?)(?:\s+(?:window|app))?$/, 'maximize'],
  [/\b(?:restore|unmaximize)\s+(?:the\s+|my\s+)?(.+?)(?:\s+(?:window|app))?$/, 'restore'],
  [/\b(?:focus|raise|bring\s+up|switch\s+to)\s+(?:the\s+|my\s+)?(.+?)(?:\s+(?:window|app))?$/, 'focus'],
  [/\bclose\s+(?:the\s+|my\s+)?(.+?)(?:\s+(?:window|app))?$/, 'close'],
];

// ---------------------------------------------------------------------- theme

function tryTheme(text: string): Intent | null {
  // Context word first: "dark"/"light" on their own must not steal "close the
  // dark window" from the window verbs below.
  const hasContext = /\b(?:theme|mode|look|appearance|style)\b/.test(text);
  if (hasContext) {
    if (/\b(?:system|auto(?:matic)?)\b/.test(text)) return { tool: 'set_theme', theme: 'system' };
    if (/\bdark\b/.test(text)) return { tool: 'set_theme', theme: 'dark' };
    if (/\blight\b/.test(text)) return { tool: 'set_theme', theme: 'light' };
  }
  // "go dark", "set it to dark", "switch to light mode" — a leading verb with
  // at most three filler words before the mode.
  const explicit = text.match(
    /^(?:go|get|set|make|switch|change|turn|put)\s+(?:\w+\s+){0,3}?(dark|light|system|auto(?:matic)?)\b/,
  );
  if (explicit !== null) {
    const mode = explicit[1] ?? '';
    if (mode === 'system' || mode.startsWith('auto')) return { tool: 'set_theme', theme: 'system' };
    if (mode === 'dark') return { tool: 'set_theme', theme: 'dark' };
    if (mode === 'light') return { tool: 'set_theme', theme: 'light' };
  }
  return null;
}

const WALLPAPER_RE = /\b(?:wallpaper|background)\b\s*(?:to|preset)?\s*:?\s*(.+)$/;

// ------------------------------------------------------------------ processes

function tryProcesses(text: string): Intent | null {
  if (/\b(?:process(?:es)?|tasks?|running)\b/.test(text) && /\b(?:list|show|what|which|any|running|are)\b/.test(text)) {
    return { tool: 'processes' };
  }
  return null;
}

const KILL_RE = /\b(?:kill|end|terminate)\s+(?:the\s+|my\s+)?(.+?)(?:\s+(?:process|app|program))?\s*$/;

function tryListApps(text: string): Intent | null {
  if (/\bapps?\b/.test(text) && /\b(?:list|show|what|which|available|installed|any)\b/.test(text)) {
    return { tool: 'list_apps' };
  }
  if (/\bwhat can you (?:do|open|launch|run)\b/.test(text)) return { tool: 'list_apps' };
  return null;
}

// ----------------------------------------------------------------- list_files

const LIST_FILES_RES: readonly RegExp[] = [
  /^(?:ls|dir)(?:\s+(.+))?$/,
  /\b(?:list|show)\s+(?:me\s+)?(?:the\s+|all\s+)?(?:files?|contents?|director(?:y|ies)|folder)\s*(?:in\s+(.+))?$/,
  /\bwhat(?:'s| is| are)\s+in\s+(.+)$/,
  /\b(?:files?|contents?)\s+in\s+(.+)$/,
];

// ------------------------------------------------------------------ find_file

const FIND_RE =
  /\b(?:find|search(?:\s+for)?|look\s+for|where(?:\s+is|\s+are|\s+did)\s+)\s*(?:the\s+|my\s+|a\s+|an\s+)?(?:file\s+|folder\s+|directory\s+)?(.+?)(?:\s+in\s+(.+))?$/;

// -------------------------------------------------------------------- make_dir

const MAKE_DIR_RE =
  /\b(?:make|create|new|add)\s+(?:me\s+)?(?:a\s+|an\s+)?(?:new\s+)?(?:folder|directory|dir)\s*(?:called|named|with\s+the\s+name)?\s*(.+?)(?:\s+in\s+(.+))?$/;

// ----------------------------------------------------------------- create_file

const CREATE_FILE_RE =
  /\b(?:create|make|write|start|new)\s+(?:me\s+)?(?:a\s+|an\s+)?(?:new\s+)?(?:note|file|document|text\s+file|txt|memo)\s*(?:called|named)?\s*(.*)$/;

const JOT_RE = /\bjot(?:\s+down)?\s+(?:a\s+note\s+)?(?:saying\s+|that\s+)?(.+)$/;

/** Split "called X saying Y" / "saying Y" / "X: Y" / bare "X" into name+content. */
function splitFileArgs(rest: string, defaultName: string): { name: string; content?: string } {
  const saying = rest.match(/^(.*?)\b(?:saying|that\s+says|with\s+the\s+(?:text|content|contents)|reading)\s*:?\s*(.+)$/);
  if (saying !== null) {
    const before = (saying[1] ?? '').trim();
    const called = before.match(/^(?:.*?\s+)?\b(?:called|named)\s+(.+)$/);
    const name = called !== null ? (called[1] ?? '').trim() : before;
    return { name: name === '' ? defaultName : unquote(name), content: unquote(saying[2] ?? '') };
  }
  const called = rest.match(/^(?:.*?\s+)?\b(?:called|named)\s+(.+)$/);
  if (called !== null) return { name: unquote((called[1] ?? '').trim()) };
  const colon = rest.match(/^([^:]+):\s*(.+)$/);
  if (colon !== null) {
    return { name: unquote((colon[1] ?? '').trim()), content: unquote(colon[2] ?? '') };
  }
  return { name: rest.trim() === '' ? defaultName : unquote(rest.trim()) };
}

// ---------------------------------------------------------- overwrite/append

const OVERWRITE_RE =
  /\b(?:overwrite|replace|rewrite)\s+(?:the\s+|my\s+)?(.+?)\s*(?:with|saying|that\s+says|to\s+say|reading)\s*:?\s*(.+)$/;

const APPEND_RES: readonly RegExp[] = [
  /\b(?:append|add)\s+(?:to\s+)?(?:the\s+|my\s+)?(.+?)\s*(?:saying|with|reading)\s*:?\s*(.+)$/,
  /\b(?:append|add)\s+to\s+(?:the\s+|my\s+)?(.+?)\s*:\s*(.+)$/,
];

// ----------------------------------------------------------------- move/copy

const MOVE_RE = /\bmove\s+(?:the\s+|my\s+)?(.+?)\s+to\s+(?:the\s+)?(.+)$/;
const COPY_RE = /\b(?:copy|duplicate)\s+(?:the\s+|my\s+)?(.+?)\s+to\s+(?:the\s+)?(.+)$/;

// ---------------------------------------------------------------------- trash

const TRASH_RE = /\b(?:delete|remove|trash|erase|drop)\s+(?:the\s+|my\s+)?(.+?)(?:\s+(?:file|folder|directory|note))?\s*$/;

// ------------------------------------------------------------------- read/open

const READ_RES: readonly RegExp[] = [
  /\bread\s+(?:me\s+)?(?:the\s+|my\s+)?(.+?)(?:\s+file)?$/,
  /\bwhat\s+(?:does|is)\s+(?:the\s+|my\s+)?(.+?)\s+(?:say|contain|read|show)\b/,
];

const OPEN_RE = /\b(?:open|launch|start|run|show)\s+(?:me\s+)?(?:the\s+|my\s+|a\s+|an\s+)?(.+?)(?:\s+app)?$/;

/** A bare app name ("calculator") — the last resort before giving up. */
function bareApp(text: string): string | null {
  for (const [appId, aliases] of Object.entries(APP_ALIASES)) {
    if (aliases.includes(text)) return appId;
  }
  return null;
}

/**
 * Parse one utterance into a tool intent, or null when nothing matches (the
 * caller then falls through to the LLM fallback). Pure and stateless: the
 * names in the intents are raw text for tools.ts to resolve.
 */
export function parseIntent(raw: string): Intent | null {
  const text = normalize(raw);
  if (text === '') return null;

  // Specific shapes first, so "what is 17 times 23" is never an open_app and
  // "snap files to the left" is never a file move.
  const calc = tryCalculate(text);
  if (calc !== null) return calc;

  const tetris = tryTetris(text);
  if (tetris !== null) return tetris;

  if (HUSH_RE.test(text)) return { tool: 'hush' };

  const snap = text.match(SNAP_RE);
  if (snap !== null) {
    return {
      tool: 'window',
      target: cleanName(snap[1] ?? ''),
      action: snap[2] === 'left' ? 'snapLeft' : 'snapRight',
    };
  }

  // Theme and wallpaper before the window verbs: "switch to dark mode" must
  // not be captured by the "switch to <window>" focus pattern.
  const theme = tryTheme(text);
  if (theme !== null) return theme;

  const wallpaper = text.match(WALLPAPER_RE);
  if (wallpaper !== null) return { tool: 'set_wallpaper', name: cleanName(wallpaper[1] ?? '') };

  for (const [pattern, action] of WINDOW_VERBS) {
    const match = text.match(pattern);
    if (match !== null) {
      return { tool: 'window', target: cleanName(match[1] ?? ''), action };
    }
  }

  const processes = tryProcesses(text);
  if (processes !== null) return processes;

  const kill = text.match(KILL_RE);
  if (kill !== null) return { tool: 'kill_process', target: cleanName(kill[1] ?? '') };

  const listApps = tryListApps(text);
  if (listApps !== null) return listApps;

  for (const pattern of LIST_FILES_RES) {
    const match = text.match(pattern);
    if (match !== null) {
      const path = match[1];
      return path === undefined ? { tool: 'list_files' } : { tool: 'list_files', path: cleanName(path) };
    }
  }

  const find = text.match(FIND_RE);
  if (find !== null) {
    const where = find[2];
    // "find the file called notes" captures "called notes" — drop the lead-in.
    const name = cleanName((find[1] ?? '').replace(/^(?:called|named)\s+/, ''));
    return {
      tool: 'find_file',
      name,
      ...(where === undefined ? {} : { in: cleanName(where) }),
    };
  }

  const makeDir = text.match(MAKE_DIR_RE);
  if (makeDir !== null) {
    const where = makeDir[2];
    return {
      tool: 'make_dir',
      name: cleanName(makeDir[1] ?? ''),
      ...(where === undefined ? {} : { in: cleanName(where) }),
    };
  }

  const jot = text.match(JOT_RE);
  if (jot !== null) {
    return { tool: 'create_file', name: 'notes.txt', content: unquote(jot[1] ?? '') };
  }

  const create = text.match(CREATE_FILE_RE);
  if (create !== null) {
    const rest = (create[1] ?? '').trim();
    const kind = rest === '' || /note|memo/.test(text) ? 'notes.txt' : '';
    const parts = splitFileArgs(rest, kind);
    return {
      tool: 'create_file',
      name: parts.name,
      ...(parts.content === undefined ? {} : { content: parts.content }),
    };
  }

  const overwrite = text.match(OVERWRITE_RE);
  if (overwrite !== null) {
    return {
      tool: 'overwrite_file',
      target: cleanName(overwrite[1] ?? ''),
      content: unquote(overwrite[2] ?? ''),
    };
  }

  for (const pattern of APPEND_RES) {
    const match = text.match(pattern);
    if (match !== null) {
      return {
        tool: 'append_file',
        target: cleanName(match[1] ?? ''),
        content: unquote(match[2] ?? ''),
      };
    }
  }

  const move = text.match(MOVE_RE);
  if (move !== null) {
    return { tool: 'move', from: cleanName(move[1] ?? ''), to: cleanName(move[2] ?? '') };
  }

  const copy = text.match(COPY_RE);
  if (copy !== null) {
    return { tool: 'copy', from: cleanName(copy[1] ?? ''), to: cleanName(copy[2] ?? '') };
  }

  const trash = text.match(TRASH_RE);
  if (trash !== null) return { tool: 'trash', target: cleanName(trash[1] ?? '') };

  for (const pattern of READ_RES) {
    const match = text.match(pattern);
    if (match !== null) return { tool: 'read_file', target: cleanName(match[1] ?? '') };
  }

  const open = text.match(OPEN_RE);
  if (open !== null) {
    const target = cleanName(open[1] ?? '');
    if (target !== '') return { tool: 'open_anything', target };
  }

  const bare = bareApp(text);
  if (bare !== null) return { tool: 'open_anything', target: bare };

  return null;
}
