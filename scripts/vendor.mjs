// Vendor the model assets the upstream LLM app needs into public/models/,
// per docs/INTEGRATION_PLAN.md §2.4 and the pin recorded in docs/DECISIONS.md
// (toeffe/LLM @ 43975e7).
//
// The upstream repo is cloned into .cache/upstream/LLM (or reused when
// present) and checked out at the pinned commit. Every file is copied only
// after its SHA-256 matches the hash recorded below; the sanoASR weights are
// additionally cross-checked against the upstream models.json manifest, so a
// silent upstream change cannot slip through even inside the pin.
//
// Usage: npm run vendor

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REMOTE = 'https://github.com/toeffe/LLM.git';
const PIN = '43975e70fac4ec3af3cb3fbefc56424de4c1a9d0';
const CLONE_DIR = join(ROOT, '.cache', 'upstream', 'LLM');
const ASR_MANIFEST = join(CLONE_DIR, 'vendor', 'sanoasr', 'models.json');

/** Source path (relative to the clone) → destination + expected SHA-256. */
const FILES = [
  {
    from: 'models/minimind-3.q8.gguf',
    to: 'public/models/llm/minimind-3.q8.gguf',
    sha256: 'c994601ed72cb24addd206ed28ee7e8cea0283081a0434947c4e1e7a6d2ce45e',
  },
  {
    from: 'vendor/sanoasr/models.json',
    to: 'public/models/asr/models.json',
    sha256: 'e05c94f0fab2d7260ebe21ccc445adc1e62e324338daf2ad18a3190355d7494f',
  },
  {
    from: 'vendor/sanoasr/models/sanoasr-2m.i8.rtw',
    to: 'public/models/asr/models/sanoasr-2m.i8.rtw',
    sha256: 'd31d1a9759cdafedaacb8a18dc90d7203f3b0cfc86e4f396cf02c36c6b2c9e7f',
  },
  {
    from: 'vendor/sanoasr/models/sanoasr-5m.i8.rtw',
    to: 'public/models/asr/models/sanoasr-5m.i8.rtw',
    sha256: '5fa1245d216a7d227f354bad3c28cbd67b2bd2da15ec4560c15052957f14e971',
  },
  {
    from: 'vendor/speech/danish/models/config.json',
    to: 'public/models/tts-da/config.json',
    sha256: '87a68d127b0aabfabfdc410da4e21f2f1090006d3364b65c6bc14eddb617e9f8',
  },
  {
    from: 'vendor/speech/danish/models/danish_vocab.json',
    to: 'public/models/tts-da/danish_vocab.json',
    sha256: '4c3b62167509a1e3f0b639c185810d22c8df25c49ac216b834b1872006415437',
  },
  {
    from: 'vendor/speech/danish/models/lexicon.json',
    to: 'public/models/tts-da/lexicon.json',
    sha256: '764e676f15e0bfdd9edbcebc1d13f80f32c3252d43fcd2cb918bc8926b2d8d7f',
  },
  {
    from: 'vendor/speech/danish/models/danish_g2p.json',
    to: 'public/models/tts-da/danish_g2p.json',
    sha256: '3ac47efc3a8b88d59e566f34a87e49cca892c1e9950c3d1b351f320def8bc70b',
  },
  {
    from: 'vendor/speech/danish/models/danish_g2p_encoder.onnx',
    to: 'public/models/tts-da/danish_g2p_encoder.onnx',
    sha256: 'f1835fd6abe027a5ab7ca70be8cab1db1466bd62fcdfa00f7e89eca051901590',
  },
  {
    from: 'vendor/speech/danish/models/danish_g2p_decoder.onnx',
    to: 'public/models/tts-da/danish_g2p_decoder.onnx',
    sha256: '96daa465233380994134902c8d1e253c85fcda39212c1120463301852a1e7156',
  },
  {
    from: 'vendor/speech/danish/models/paradee_da_int8.onnx',
    to: 'public/models/tts-da/paradee_da_int8.onnx',
    sha256: '5752ff1fd204df392acf27bb9dc9af369b9df3e073a841e81cc080c755f4b648',
  },
];

function fail(message) {
  console.error(message);
  process.exit(1);
}

function git(args) {
  const result = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  if (result.status !== 0) fail(`git ${args.join(' ')} failed:\n${result.stderr || result.stdout}`);
  return (result.stdout || '').trim();
}

function sha256OfFile(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

// 1. Clone (or reuse) the upstream repo under .cache/ and check out the pin.
if (!existsSync(join(CLONE_DIR, '.git'))) {
  console.log(`Cloning ${REMOTE} into ${CLONE_DIR} …`);
  git(['clone', REMOTE, CLONE_DIR]);
} else {
  console.log(`Reusing existing clone in ${CLONE_DIR}`);
}
git(['-C', CLONE_DIR, 'checkout', '--detach', PIN]);
console.log(`Upstream checked out at ${PIN.slice(0, 7)}`);

// 2. Cross-check the sanoASR weights against the upstream manifest itself:
// every entry's sha256 and byte count must agree with the clone, and the
// manifest's own hash is covered by FILES above.
const manifest = JSON.parse(readFileSync(ASR_MANIFEST, 'utf8'));
if (!Array.isArray(manifest.models) || manifest.models.length === 0) fail(`${ASR_MANIFEST}: no models listed`);
for (const entry of manifest.models) {
  const url = typeof entry.url === 'string' ? entry.url : null;
  const expected = typeof entry.sha256 === 'string' ? entry.sha256 : null;
  const bytes = typeof entry.bytes === 'number' ? entry.bytes : null;
  if (url === null || expected === null || bytes === null) fail(`${ASR_MANIFEST}: malformed entry`);
  const srcPath = join(CLONE_DIR, 'vendor', 'sanoasr', url);
  const actual = sha256OfFile(srcPath);
  if (actual !== expected) fail(`${srcPath}: manifest sha256 ${expected} != actual ${actual}`);
  if (statSync(srcPath).size !== bytes) fail(`${srcPath}: manifest bytes ${bytes} != actual ${statSync(srcPath).size}`);
}

// 3. Verify every source file, then copy (idempotent: an already-correct
// destination is left untouched).
let copied = 0;
let totalBytes = 0;
for (const file of FILES) {
  const srcPath = join(CLONE_DIR, file.from);
  if (!existsSync(srcPath)) fail(`${srcPath}: missing from the pinned clone`);
  const actual = sha256OfFile(srcPath);
  if (actual !== file.sha256) {
    fail(`${file.from}: sha256 ${actual} != recorded ${file.sha256} — upstream moved inside the pin?`);
  }
  const destPath = join(ROOT, file.to);
  if (existsSync(destPath) && sha256OfFile(destPath) === file.sha256) {
    console.log(`  up to date  ${file.to}`);
    continue;
  }
  mkdirSync(dirname(destPath), { recursive: true });
  copyFileSync(srcPath, destPath);
  const size = statSync(destPath).size;
  totalBytes += size;
  copied += 1;
  console.log(`  vendored     ${file.to} (${size} bytes)`);
}
console.log(`Done: ${copied} file(s) copied, ${totalBytes} bytes written.`);
