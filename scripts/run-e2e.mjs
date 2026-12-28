// Run the Playwright e2e suite with the browser downloads pinned to this
// project's .cache/ms-playwright (AGENTS.md: caches stay under .cache/).
// A PLAYWRIGHT_BROWSERS_PATH already exported by the caller wins, so CI or
// a manual run can still point elsewhere. Extra CLI args are forwarded, so
// `npm run test:e2e -- --grep tetris` works.

import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js');

const result = spawnSync(process.execPath, [CLI, 'test', ...process.argv.slice(2)], {
  cwd: ROOT,
  env: {
    ...process.env,
    PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || resolve(ROOT, '.cache', 'ms-playwright'),
  },
  stdio: 'inherit',
});
process.exit(result.status ?? 1);
