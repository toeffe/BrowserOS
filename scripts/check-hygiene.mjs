// Repo-hygiene checks (docs/INTEGRATION_PLAN.md §5.3 "Repo hygiene"):
//   1. no `toeffe.uk` in any shipped file (src/, public/, index.html, e2e/) —
//      the only allowed references live in docs/ and this script;
//   2. the build output (dist/, when it exists) stays under 1 GB;
//   3. no single file over 100 MB anywhere in the shipped trees.
//
// Binary assets (.gguf, .onnx, .rtw, .wasm) are too big to scan as text, so
// the URL scan covers text files up to 20 MB; the size rules still cover
// every file. Exit code 1 = violation, 0 = clean.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FORBIDDEN = 'toeffe.uk';
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_DIST_BYTES = 1024 * 1024 * 1024;
const TEXT_SCAN_LIMIT = 20 * 1024 * 1024;
const DIRS = ['src', 'public', 'e2e'];
const EXTRA_FILES = ['index.html'];

function walk(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

const problems = [];

// 1 + 3: scan the shipped trees.
const files = [];
for (const dir of DIRS) walk(join(ROOT, dir), files);
for (const f of EXTRA_FILES) files.push(join(ROOT, f));

for (const file of files) {
  const size = statSync(file).size;
  if (size > MAX_FILE_BYTES) {
    problems.push(`${file}: ${size} bytes > 100 MB limit`);
    continue;
  }
  if (size > TEXT_SCAN_LIMIT) continue; // binaries: covered by the size rule
  const ext = extname(file);
  if (!['.ts', '.tsx', '.js', '.mjs', '.cjs', '.html', '.css', '.json', '.md', '.yml', '.yaml', '.txt'].includes(ext)) continue;
  if (readFileSync(file, 'utf8').includes(FORBIDDEN)) {
    problems.push(`${file}: contains "${FORBIDDEN}"`);
  }
}

// 2: build output size (only when a build exists).
const dist = join(ROOT, 'dist');
let distBytes = 0;
try {
  for (const file of walk(dist, [])) distBytes += statSync(file).size;
  if (distBytes > MAX_DIST_BYTES) {
    problems.push(`dist/: ${distBytes} bytes > 1 GB limit`);
  }
} catch {
  // No dist/ yet — nothing to measure; CI builds before running this.
}

if (problems.length > 0) {
  for (const p of problems) console.error(`hygiene: ${p}`);
  console.error(`hygiene: ${String(problems.length)} violation(s)`);
  process.exit(1);
}
console.log('hygiene: clean (no toeffe.uk in shipped files, sizes within limits)');
