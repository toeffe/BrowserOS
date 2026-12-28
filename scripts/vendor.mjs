// Vendor the assets and engine code the upstream LLM app needs, per
// docs/INTEGRATION_PLAN.md §2 and §2.4 and the pin recorded in docs/DECISIONS.md
// (toeffe/LLM @ 43975e7).
//
// Model assets land in public/models/ (served as-is); Phase 3 engine code
// lands in src/vendor/ (bundled by Vite, never imported from public/) or
// public/vendor/ (files that must keep their relative URLs at runtime).
//
// The upstream repo is cloned into .cache/upstream/LLM (or reused when
// present) and checked out at the pinned commit. Every file is copied only
// after its SHA-256 matches the hash recorded below; the sanoASR weights are
// additionally cross-checked against the upstream models.json manifest, so a
// silent upstream change cannot slip through even inside the pin. FILES entries
// carrying an `npm` key (the wllama engine) instead come from a hash-verified
// npm tarball cached under .cache/npm/ — see NPM_CACHE below.
//
// PATCHES below hold our small, line-level changes to vendored files (see
// docs/INTEGRATION_PLAN.md §2 "patches/"). They are applied after the
// hash-verified copy; the destination is up to date only when its hash
// matches the patched content, so repeat runs stay stable.
//
// Usage: npm run vendor

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REMOTE = 'https://github.com/toeffe/LLM.git';
const PIN = '43975e70fac4ec3af3cb3fbefc56424de4c1a9d0';
const CLONE_DIR = join(ROOT, '.cache', 'upstream', 'LLM');
const ASR_MANIFEST = join(CLONE_DIR, 'vendor', 'sanoasr', 'models.json');

// npm tarball source: the wllama engine is vendored from the npm registry
// (upgraded 3.13.0 → 4.1.0 per docs/INTEGRATION_PLAN.md §Versions; the pinned
// upstream clone carries 3.13, which we no longer use). Each npm package is
// downloaded to .cache/npm/, verified against the registry's sha512
// `integrity`, and extracted once under .cache/npm/<slug>-<version>/; the
// extracted package/ directory is the source root for its FILES entries.
const NPM_CACHE = join(ROOT, '.cache', 'npm');
/** Resolved npm package roots, keyed by "name@version" (filled before copying). */
const npmRoots = new Map();

/** The @wllama/wllama release we vendor (referenced by the FILES entries). */
const WLLAMA = {
  name: '@wllama/wllama',
  version: '4.1.0',
  integrity:
    'sha512-xth8DsL5/pxqZXf48TiY7Y+kRz/mmpxe8DMwuxeid8Mbzj5NoymuLVk4NpAlHxg2R8eD3bcFJv/IIVqGlF8HxQ==',
};

/** Source path (relative to the clone, or to an npm package root) → destination + expected SHA-256. */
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
  // Phase 3 — wllama engine: bundled by Vite from src/vendor/, wasm served
  // as-is from public/vendor/ (llm.ts points pathConfig at it). Sourced from
  // the npm tarball, upgraded 3.13.0 → 4.1.0 (docs/INTEGRATION_PLAN.md
  // §Versions); the pinned upstream clone carries 3.13, which we no longer use.
  {
    npm: WLLAMA,
    from: 'esm/index.js',
    to: 'src/vendor/wllama/index.js',
    sha256: '39fe66c525981b00933f01f2d974cca051fd408cac27cf00720f8daf0421ac39',
  },
  {
    npm: WLLAMA,
    from: 'LICENCE',
    to: 'src/vendor/wllama/LICENCE',
    sha256: '5866e3bd7e3cbd3f7c8bea6efd8a1e7fa7cc8de68c30f428aff7c6584a0fb720',
  },
  {
    npm: WLLAMA,
    from: 'esm/wasm/wllama.wasm',
    to: 'public/vendor/wllama.wasm',
    sha256: '4479bbad00e1d88b434c846313ceac3e47b4fb96107e691546e78ea3d99f62f5',
  },
  // Phase 3 — sanoASR engine: worker + engine + models + ratna mjs glue are
  // bundled by Vite (the worker is spawned with type:"module"); the ratna
  // .wasm binaries and the capture worklet pair are served as-is under
  // public/vendor/sanoasr/ because capture-worklet.js imports ./resampler.js
  // relatively at AudioWorklet runtime.
  {
    from: 'vendor/sanoasr/worker.js',
    to: 'src/vendor/sanoasr/worker.js',
    sha256: 'bc88989630c11e2a470e52022374ab8d1d9cbf61cbe2f25c08d713b952892533',
  },
  {
    from: 'vendor/sanoasr/engine.js',
    to: 'src/vendor/sanoasr/engine.js',
    sha256: '293c8802678aaf4486375fb65afad75aa18228150f7019d73d3e2ebfed3e3305',
  },
  {
    from: 'vendor/sanoasr/models.js',
    to: 'src/vendor/sanoasr/models.js',
    sha256: '279ed3c47dde51e8a54065a52b2d02088f89bc0011facc00a527d60e20eea018',
  },
  {
    from: 'vendor/sanoasr/wasm/ratna.mjs',
    to: 'src/vendor/sanoasr/wasm/ratna.mjs',
    sha256: '192b42486b0f5f086c74593d393297cfd0691811715811520812b2d2e0f8ce09',
  },
  {
    from: 'vendor/sanoasr/wasm/ratna-simd.mjs',
    to: 'src/vendor/sanoasr/wasm/ratna-simd.mjs',
    sha256: '65c162126541aca0093bb19b8f2d3486647362f533fb989ae92fcf3c60e153ea',
  },
  {
    from: 'vendor/sanoasr/wasm/ratna.wasm',
    to: 'public/vendor/sanoasr/wasm/ratna.wasm',
    sha256: 'c61630a724b51e8114c43452a8a44ba234b2981a6d34c354501754f8a1fe09fe',
  },
  {
    from: 'vendor/sanoasr/wasm/ratna-simd.wasm',
    to: 'public/vendor/sanoasr/wasm/ratna-simd.wasm',
    sha256: '335fa2a0f6cd3189de84a8ec2bef4f218453942edbfc83051070922faf424fba',
  },
  {
    from: 'vendor/sanoasr/capture-worklet.js',
    to: 'public/vendor/sanoasr/capture-worklet.js',
    sha256: 'df832c755027930ab272a5e4760fbcce6bc5d4e3c9ad0f08c2bafca844a47807',
  },
  {
    from: 'vendor/sanoasr/resampler.js',
    to: 'public/vendor/sanoasr/resampler.js',
    sha256: '4c8eb2b7056a773519174f6883054021d884c7849b7faa856618682ba9c87c55',
  },
  {
    from: 'vendor/sanoasr/THIRD_PARTY_NOTICES.md',
    to: 'src/vendor/sanoasr/THIRD_PARTY_NOTICES.md',
    sha256: '1f066ca1d625b47634de053788dbed6b82c1e1426bcd5b0d11f3cf5ac545481f',
  },
  // Phase 3 — speech: Paradee English TTS + misaki G2P bridge + the Danish
  // Paradee backend (g2p/normalizer/vocab are imported relatively by
  // danish/tts.js, so the whole directory is bundled together).
  {
    from: 'vendor/speech/tts.js',
    to: 'src/vendor/speech/tts.js',
    sha256: '5438730cfea80205c02b9f43def9ccc6e8352102a2ddff53581a5127e9165175',
  },
  {
    from: 'vendor/speech/misaki.js',
    to: 'src/vendor/speech/misaki.js',
    sha256: 'bac61786dc1aa1f14375868a7919df4256880fad8c833748118f944c88c4ce9a',
  },
  {
    from: 'vendor/speech/danish/tts.js',
    to: 'src/vendor/speech/danish/tts.js',
    sha256: 'ea67684ccef041bfbda7b4a4ce3c3180d7865e221e45c3ebea52317d456ea038',
  },
  {
    from: 'vendor/speech/danish/g2p.js',
    to: 'src/vendor/speech/danish/g2p.js',
    sha256: '6775242a1c7688985de50aeea2db1acdc74402c3e8de6b3efa24935d29259566',
  },
  {
    from: 'vendor/speech/danish/normalizer.js',
    to: 'src/vendor/speech/danish/normalizer.js',
    sha256: '51e5ffa53a3b4b66a364de3761b0aa1ac91461c7e277efae5500703f162d885b',
  },
  {
    from: 'vendor/speech/danish/vocab.js',
    to: 'src/vendor/speech/danish/vocab.js',
    sha256: 'a148697f30d2beed9f05cdeaaaeef0a5964ca3454b6afde412396643554ac636',
  },
];

/**
 * Our line-level changes to vendored files, keyed by destination path.
 * Every find/replace pair is single-line so the patches cannot depend on
 * the checkout's line endings (the clone is LF in git but CRLF on disk
 * here). A target that is missing or ambiguous fails the run, so a drifted
 * pin can never ship unpatched code silently.
 */
const PATCHES = {
  // Bump onnxruntime-web 1.21.0 -> 1.31.1 (docs/DECISIONS.md: 1.31.0 is 404
  // on jsDelivr). The import path and the wasmPaths directory are stable
  // across both versions; 1.31.1 ships only ort-wasm-simd-threaded binaries,
  // which is fine: both backends set numThreads = 1 (no crossOriginIsolated
  // requirement) and the app is cross-origin isolated regardless (Phase 2).
  // Each target is unique per file: the import line ends in
  // dist/ort.wasm.min.mjs, the wasmPaths line ends in dist/' (quote).
  'src/vendor/speech/tts.js': [
    {
      find: 'onnxruntime-web@1.21.0/dist/ort.wasm.min.mjs',
      replace: 'onnxruntime-web@1.31.1/dist/ort.wasm.min.mjs',
    },
    {
      find: "onnxruntime-web@1.21.0/dist/'",
      replace: "onnxruntime-web@1.31.1/dist/'",
    },
  ],
  // The ratna wasm binaries are served as-is from public/vendor/sanoasr/
  // (Vite bundles the .mjs glue but not the .wasm), so the engine must be
  // told where to fetch them instead of resolving relative to the bundle.
  'src/vendor/sanoasr/worker.js': [
    {
      find: 'engine = await RatnaEngine.create(loaded.bytes);',
      replace:
        'engine = await RatnaEngine.create(loaded.bytes, { locateFile: name => `/vendor/sanoasr/wasm/${name}` });',
    },
  ],
  // The Danish Paradee model files are served from public/models/tts-da/
  // (Phase 2), not next to this file, so every URL becomes absolute.
  // cached() only ever does String(url)/fetch(href), so strings are fine.
  'src/vendor/speech/danish/tts.js': [
    {
      find: "const ROOT = new URL('.', import.meta.url);",
      replace: '// URLs below are absolute: the model assets are served from public/models/tts-da/.',
    },
    {
      find: "config: new URL('./models/config.json', ROOT),",
      replace: "config: '/models/tts-da/config.json',",
    },
    {
      find: "vocab: new URL('./models/danish_vocab.json', ROOT),",
      replace: "vocab: '/models/tts-da/danish_vocab.json',",
    },
    {
      find: "lexicon: new URL('./models/lexicon.json', ROOT),",
      replace: "lexicon: '/models/tts-da/lexicon.json',",
    },
    {
      find: "g2pMeta: new URL('./models/danish_g2p.json', ROOT),",
      replace: "g2pMeta: '/models/tts-da/danish_g2p.json',",
    },
    {
      find: "encoder: new URL('./models/danish_g2p_encoder.onnx', ROOT),",
      replace: "encoder: '/models/tts-da/danish_g2p_encoder.onnx',",
    },
    {
      find: "decoder: new URL('./models/danish_g2p_decoder.onnx', ROOT),",
      replace: "decoder: '/models/tts-da/danish_g2p_decoder.onnx',",
    },
    {
      find: "acoustic: new URL('./models/paradee_da_int8.onnx', ROOT),",
      replace: "acoustic: '/models/tts-da/paradee_da_int8.onnx',",
    },
    // Same onnxruntime-web 1.21.0 -> 1.31.1 bump as src/vendor/speech/tts.js
    // (see the comment on that entry); both targets are unique in this file.
    {
      find: 'onnxruntime-web@1.21.0/dist/ort.wasm.min.mjs',
      replace: 'onnxruntime-web@1.31.1/dist/ort.wasm.min.mjs',
    },
    {
      find: "onnxruntime-web@1.21.0/dist/'",
      replace: "onnxruntime-web@1.31.1/dist/'",
    },
  ],
};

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

/** True when the tarball on disk hashes to the registry's recorded integrity. */
function npmIntegrityOk(tgzPath, integrity) {
  const dash = integrity.indexOf('-');
  if (dash === -1) return false;
  const actual = createHash(integrity.slice(0, dash))
    .update(readFileSync(tgzPath))
    .digest('base64');
  return actual === integrity.slice(dash + 1);
}

/**
 * Download (when missing or corrupt), verify and extract one npm package, and
 * return the directory that acts as its FILES source root. Idempotent: a
 * verified tarball and an already-extracted package are reused.
 */
async function fetchNpmPackage(spec) {
  const slug = spec.name.split('/').pop();
  const dir = join(NPM_CACHE, `${slug}-${spec.version}`);
  const root = join(dir, 'package');
  const tgzPath = join(NPM_CACHE, `${slug}-${spec.version}.tgz`);
  if (!existsSync(tgzPath) || !npmIntegrityOk(tgzPath, spec.integrity)) {
    const url = `https://registry.npmjs.org/${spec.name}/-/${slug}-${spec.version}.tgz`;
    console.log(`Downloading ${url} …`);
    const response = await fetch(url);
    if (!response.ok) fail(`download ${url}: HTTP ${response.status}`);
    mkdirSync(NPM_CACHE, { recursive: true });
    writeFileSync(tgzPath, new Uint8Array(await response.arrayBuffer()));
    if (!npmIntegrityOk(tgzPath, spec.integrity)) fail(`${tgzPath}: sha512 integrity mismatch`);
  }
  if (!existsSync(root)) {
    mkdirSync(dir, { recursive: true });
    const result = spawnSync('tar', ['-xzf', tgzPath, '-C', dir], { encoding: 'utf8' });
    if (result.status !== 0) fail(`tar -xzf ${tgzPath} failed:\n${result.stderr || result.stdout}`);
  }
  if (!existsSync(root)) fail(`${root}: missing after extraction`);
  return root;
}

/** A FILES entry's source directory: the npm package root, or the upstream clone. */
function sourceBase(file) {
  if (file.npm === undefined) return CLONE_DIR;
  const root = npmRoots.get(`${file.npm.name}@${file.npm.version}`);
  if (root === undefined) fail(`npm package not pre-fetched: ${file.npm.name}@${file.npm.version}`);
  return root;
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

// 3. Pre-fetch the npm-sourced packages (top-level await; this is an ES
// module), then verify every source file and copy. The copy is idempotent: an
// already-correct destination is left untouched. Files listed in PATCHES are
// patched after the verified copy; their destination counts as up to date only
// when its hash matches the patched content, so repeat runs stay stable.
for (const file of FILES) {
  if (file.npm === undefined) continue;
  const key = `${file.npm.name}@${file.npm.version}`;
  if (npmRoots.has(key)) continue;
  npmRoots.set(key, await fetchNpmPackage(file.npm));
}
let copied = 0;
let totalBytes = 0;
for (const file of FILES) {
  const srcPath = join(sourceBase(file), file.from);
  if (!existsSync(srcPath)) fail(`${srcPath}: missing from its source (${file.npm === undefined ? 'pinned clone' : 'npm package'})`);
  const sourceSha = sha256OfFile(srcPath);
  if (sourceSha !== file.sha256) {
    fail(`${file.from}: sha256 ${sourceSha} != recorded ${file.sha256} — upstream moved inside the pin?`);
  }
  const patches = PATCHES[file.to];
  let patchedText = null;
  if (patches) {
    // Read as text so the line-level replacements cannot depend on the
    // checkout's line endings (every find/replace pair is single-line).
    let text = readFileSync(srcPath, 'utf8');
    for (const patch of patches) {
      const first = text.indexOf(patch.find);
      if (first === -1) fail(`${file.to}: patch target not found — upstream pin drifted?`);
      if (text.indexOf(patch.find, first + patch.find.length) !== -1) {
        fail(`${file.to}: patch target is ambiguous (matches more than once)`);
      }
      text = text.slice(0, first) + patch.replace + text.slice(first + patch.find.length);
    }
    patchedText = text;
  }
  const expectedSha =
    patchedText === null ? sourceSha : createHash('sha256').update(patchedText).digest('hex');
  const destPath = join(ROOT, file.to);
  if (existsSync(destPath) && sha256OfFile(destPath) === expectedSha) {
    console.log(`  up to date  ${file.to}`);
    continue;
  }
  mkdirSync(dirname(destPath), { recursive: true });
  if (patchedText === null) copyFileSync(srcPath, destPath);
  else writeFileSync(destPath, patchedText);
  const size = statSync(destPath).size;
  totalBytes += size;
  copied += 1;
  console.log(`  vendored     ${file.to} (${size} bytes)`);
}
console.log(`Done: ${copied} file(s) copied, ${totalBytes} bytes written.`);
