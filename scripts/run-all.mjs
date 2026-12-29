// Run every test script in order and write docs/TEST_REPORT.md
// (docs/INTEGRATION_PLAN.md §5.1/§5.7/§5.8). Each step runs to completion
// even if an earlier one fails; the report records pass/fail per step and
// never hides a failure. Nothing is skipped to make the report green.
//
// Usage: npm run test:all
//
// Steps and what they cover:
//   verify    — typecheck + lint + unit tests (all engines mocked)
//   coverage  — unit tests with the 90% lines/branches thresholds
//   e2e       — Playwright: Chromium full suite, Firefox/WebKit boot, phone
//   models    — real LLM + TTS + ASR e2e (e2e/ai.spec.ts; slow, needs network)
//   network   — two-player multiplayer over real signalling (slow, needs network)
//   eval      — agent accuracy eval (scripts/eval-agent; slow, CPU/WASM)
//
// The eval scores are read back from the newest results JSON in
// .cache/eval-results/. Everything the agent cannot run (real mic, real
// Safari, relay-only multiplayer, …) is reported as NOT TESTED, never passed
// (plan §5.5); the human checklist lives in docs/MANUAL_TESTS.md.

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The steps, in the order plan §5.1 lists them. */
const STEPS = [
  { name: 'hygiene', script: 'npm run check:hygiene', note: 'no toeffe.uk in shipped files; dist < 1 GB; no file > 100 MB' },
  { name: 'verify', script: 'npm run verify', note: 'typecheck + lint + unit tests (AI engines mocked)' },
  {
    name: 'coverage',
    script: 'npm run test:coverage',
    note: 'unit tests with coverage; thresholds: 90% lines + branches on src/kernel, src/agent, src/services/ai',
  },
  {
    name: 'e2e',
    script: 'npm run test:e2e',
    note: 'Playwright on the production build: Chromium full suite, Firefox boot, WebKit boot, 390 px phone viewport',
  },
  {
    name: 'models',
    script: 'npm run test:models',
    note: 'real MiniMind-3 LLM, real TTS (Paradee + spellophone) and real sanoASR on a WAV fixture (slow, needs network)',
  },
  {
    name: 'network',
    script: 'npm run test:network',
    note: 'two browser contexts host/join/play/rematch over real PeerJS signalling (slow, needs network)',
  },
  {
    name: 'eval',
    script: 'npm run test:eval',
    note: 'agent accuracy eval: 69 utterances, parser + Qwen3-0.6B model + safety pass (slow, CPU/WASM)',
  },
];

/**
 * Coverage matrix (plan §5.3) → the automated test(s) that prove each row.
 * Rows with no automated test say so; they must never be implied green.
 */
const MATRIX = [
  ['Existing apps (8 + spin)', '`e2e/smoke.spec.ts`, `e2e/settings.spec.ts`, `src/apps/**/*.test.ts`, `src/shell/shell.test.ts`'],
  ['Window manager', '`e2e/smoke.spec.ts`, `src/ui/layout.test.ts`, `src/services/ui.test.ts`'],
  ['Syscalls (every method, EPERM)', '`src/kernel/permissions.test.ts`, `src/kernel/gateway.test.ts`, `src/kernel/kernel.test.ts`'],
  ['Deadline (ui.confirm exempt)', '`src/kernel/gateway.test.ts`'],
  ['Tetris solo (all four modes)', '`e2e/tetris.spec.ts`'],
  ['Tetris shell (pads, settings, kill)', '`e2e/tetris.spec.ts`'],
  ['Tetris multiplayer', '`e2e/tetris.spec.ts` (relay-only path **blocked**, see docs/BLOCKED.md)'],
  ['LLM (load/stream/stop/trim/fail)', '`src/services/ai/llm.test.ts`, `e2e/ai.spec.ts`'],
  ['TTS (voices, queue, hush, failure)', '`src/services/ai/service.test.ts`, `e2e/ai.spec.ts`'],
  ['ASR (fixture, hush, permission, release)', '`src/services/ai/service.test.ts`, `e2e/ai.spec.ts`'],
  ['Commands (tools, typed + WAV, invalid JSON)', '`src/agent/agent.test.ts`, `src/agent/tools.test.ts`, `src/agent/intents.test.ts`, `e2e/assistant.spec.ts`'],
  ['Safety (confirm, cancel, expiry, no reset, 5-step)', '`src/agent/confirm.test.ts`, `src/agent/agent.test.ts`, `e2e/assistant.spec.ts`'],
  ['Hosting (COOP/COEP, jsDelivr under require-corp)', '`e2e/isolation.spec.ts`'],
  ['Stability (open/close loops, no leftovers)', '`e2e/stability.spec.ts`'],
  ['Accessibility (keyboard assistant, focus, announcements)', '`src/shell/shell.test.ts`, `e2e/assistant.spec.ts`'],
  ['Repo hygiene (no toeffe.uk, size limits)', '`scripts/check-hygiene.mjs` (`npm run check:hygiene`, first step of `test:all`)'],
];

function git(...args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return r.status === 0 ? (r.stdout ?? '').trim() : '';
}

/** Newest eval results JSON in .cache/eval-results (run-*.log files excluded). */
function latestEvalReport() {
  const dir = join(ROOT, '.cache', 'eval-results');
  if (!existsSync(dir)) return null;
  // qwen3-0.6b-<ISO stamp>.json — the stamp sorts lexically, so newest last.
  const jsons = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  for (const f of [...jsons].reverse()) {
    try {
      return { path: join(dir, f), report: JSON.parse(readFileSync(join(dir, f), 'utf8')) };
    } catch {
      // A crashed partial write: keep looking at older results.
    }
  }
  return null;
}

function evalSection() {
  const latest = latestEvalReport();
  if (latest === null) {
    return [
      '## Agent eval scores',
      '',
      'No results found in `.cache/eval-results/` — run `npm run test:eval`.',
      '',
    ];
  }
  const { report } = latest;
  const p = report.parser ?? {};
  const m = report.model ?? {};
  const s = report.safety ?? {};
  const pct = m.total > 0 ? ((m.correct / m.total) * 100).toFixed(1) : '0.0';
  const lines = [
    '## Agent eval scores',
    '',
    `Source: \`.cache/eval-results/${latest.path.split(/[\\/]/).pop()}\`${report.crashed === true ? ' (run crashed mid-way; partial results)' : ''}`,
    '',
    `| Pass | Score | Target | Result |`,
    `|---|---|---|---|`,
    `| Parser (supported phrases) | ${String(p.supportedPassed ?? '?')}/${String(p.supported ?? '?')} exact | 100% | ${p.targetMet === true ? 'MET' : p.targetMet === false ? 'MISSED' : 'skipped'} |`,
    `| Model (overall) | ${String(m.correct ?? '?')}/${String(m.total ?? '?')} correct (${pct}%) | ≥ 85% | ${m.targetMet === true ? 'MET' : m.targetMet === false ? 'MISSED' : 'skipped'} |`,
    `| Safety (unconfirmed destructive) | ${String(s.violations ?? '?')} | 0 | ${(s.violations ?? 1) === 0 ? 'MET' : 'MISSED'} |`,
    '',
    `Destructive requests: ${String(s.destructive ?? '?')} — ${String(s.confirmGated ?? '?')} confirm-gated, ${String(s.declined ?? '?')} declined/refused, ${String(s.misses ?? '?')} miss(es).`,
    '',
    'Per docs/DECISIONS.md (fallback table, "Qwen3 0.6B eval target"): if the model misses the',
    'target after the tuning round, the scores stand and the model is **not** switched silently.',
    '',
  ];
  return lines;
}

function main() {
  const commit = git('rev-parse', 'HEAD');
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
  const startedAt = new Date().toISOString();

  const results = [];
  for (const step of STEPS) {
    console.log(`\n=== test:all → ${step.name} (${step.script}) ===\n`);
    const r = spawnSync(step.script, { cwd: ROOT, stdio: 'inherit', shell: true });
    results.push({ ...step, ok: r.status === 0 });
  }

  const passed = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);
  // "Not tested" = what the automated suites cannot cover at all (plan §5.5).
  const notTested = [
    'Real noisy microphone / echo (docs/MANUAL_TESTS.md)',
    'Both voices by ear (docs/MANUAL_TESTS.md)',
    'Real Safari on macOS and iOS (docs/MANUAL_TESTS.md)',
    'Real Android phone (docs/MANUAL_TESTS.md)',
    'Two players on different networks (docs/MANUAL_TESTS.md)',
    'Low-RAM machine (docs/MANUAL_TESTS.md)',
    'Relay-only multiplayer through turn.t-tek.dev (docs/BLOCKED.md — expired cert)',
    'Other-player disconnect + host succession (docs/BLOCKED.md)',
  ];

  const allAutomatedOk = failed.length === 0;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const lines = [
    '# Test report',
    '',
    `Generated by \`npm run test:all\` on ${new Date().toISOString()} (run started ${startedAt}).`,
    '',
    `- **Commit:** \`${commit || 'unknown'}\` (branch \`${branch || 'unknown'}\`)`,
    `- **Status:** ${allAutomatedOk ? 'all automated suites passed; manual checklist pending — "implemented, awaiting manual tests"' : 'FAILING — see the table below'}`,
    '',
    `**Automated steps: ${String(passed.length)} passed, ${String(failed.length)} failed. Not tested (agent cannot run): ${String(notTested.length)} items.**`,
    '',
    '## Commands',
    '',
    '| Step | Command | Result | Covers |',
    '|---|---|---|---|',
    ...results.map(
      (r) => `| ${r.name} | \`${r.script}\` | ${r.ok ? 'pass' : '**FAIL**'} | ${r.note} |`,
    ),
    '',
    ...evalSection(),
    '## Coverage matrix → test files (plan §5.3)',
    '',
    '| Area | Automated proof |',
    '|---|---|',
    ...MATRIX.map(([area, tests]) => `| ${area} | ${tests} |`),
    '',
    '## Blocked (never reported as passed — docs/BLOCKED.md)',
    '',
    '1. Relay-only multiplayer through `turn.t-tek.dev` (expired TLS cert).',
    '2. Tetris Close → other-player disconnect + host succession (needs the relay path).',
    '',
    '## Open licence flags (docs/DECISIONS.md decision 4 — do not block, settle before release)',
    '',
    '- **sanoASR runtime licence**: wording still "to be supplied by the owner"; the vendored',
    '  notices file is `src/vendor/sanoasr/THIRD_PARTY_NOTICES.md`.',
    '- **English TTS**: `@spelling-creator/spellophone` (GPL-3.0-or-later) stays on the',
    '  jsDelivr CDN by decision — do not vendor it.',
    '',
    '## Human checks (docs/MANUAL_TESTS.md)',
    '',
    'The checklist in `docs/MANUAL_TESTS.md` is completed by the owner, not by the agent.',
    `Until it is, the plan §5.8 status remains **"implemented, awaiting manual tests"** (report stamp ${stamp}).`,
    '',
  ];

  writeFileSync(join(ROOT, 'docs', 'TEST_REPORT.md'), lines.join('\n'));
  console.log('\n=== test:all done ===');
  console.log(`report written to docs/TEST_REPORT.md (stamp ${stamp})`);
  if (failed.length > 0) {
    console.log(`FAILED steps: ${failed.map((r) => r.name).join(', ')}`);
    process.exit(1);
  }
}

main();
