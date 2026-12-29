import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', 'test-results/**', 'playwright-report/**', 'coverage/**', 'node_modules/**', '.cache/**', 'logs/**'] },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts'],
    rules: {
      // TypeScript's compiler already reports undefined identifiers.
      'no-undef': 'off',
      eqeqeq: ['error', 'always'],
      'no-console': ['error', { allow: ['warn', 'error'] }],
      'prefer-const': 'error',
      'no-var': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
    },
  },
  {
    files: ['e2e/**/*.ts'],
    rules: {
      'no-console': 'off',
    },
  },
  {
    // Build-time Node scripts (scripts/*.mjs): CLIs run from npm, not browser
    // code. `process` is not among the parser's default globals, so declare
    // it here; the scripts also report progress with console.log, which the
    // browser-oriented rules must not police. Node 18+ exposes `fetch`
    // globally (vendor.mjs downloads npm tarballs with it).
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      globals: { process: 'readonly', console: 'readonly', fetch: 'readonly' },
    },
    rules: {
      'no-console': 'off',
    },
  },
  {
    // The agent eval harness (scripts/eval-agent/run.mjs): a Node script that
    // drives the real preview build in a headless browser. `setTimeout` is the
    // Node timer used to poll the preview server; `window` appears only inside
    // the functions handed to page.evaluate()/waitForFunction(), which are
    // serialized into the page and run there, never in Node.
    files: ['scripts/eval-agent/**/*.mjs'],
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
        fetch: 'readonly',
        setTimeout: 'readonly',
        window: 'readonly',
      },
    },
  },
  {
    // The service worker (public/sw.js) runs in the browser's worker scope:
    // `self`, `caches`, `fetch`, `Response` and friends are not declared to
    // ESLint's parser config, so no-undef is lifted for it — the same reason
    // the vendored Tetris bundle gets the exemption below.
    files: ['public/sw.js'],
    rules: {
      'no-undef': 'off',
    },
  },
  {
    // Third-party vendor code: the vendored VibeTrisimo Tetris bundle under
    // public/games/tetris/ is shipped as-is (see docs/DECISIONS.md), so the
    // project's strictness rules are exempted for it. host-bridge.js lives in
    // the same directory and matches this glob too, but it is written to
    // satisfy every other rule regardless — the exemption is not used by it.
    files: ['public/games/tetris/**/*.js'],
    rules: {
      // The bundle targets browsers without Node/TS context: browser globals
      // are undeclared to ESLint's parser config.
      'no-undef': 'off',
      // Intentional expression-only statements (e.g. `bot.ready;`).
      '@typescript-eslint/no-unused-expressions': 'off',
      // Unused function parameters are part of the bundle's call signatures.
      '@typescript-eslint/no-unused-vars': 'off',
      // Intentional empty catch blocks guard optional teardown paths.
      'no-empty': 'off',
      // Assignments followed by reassignment appear in state machines.
      'no-useless-assignment': 'off',
      // `const self = this;` closures are the bundle's pattern.
      '@typescript-eslint/no-this-alias': 'off',
      // Large numeric literals are board/level constants.
      'no-loss-of-precision': 'off',
      // Regexes matching control chars parse game key bindings.
      'no-control-regex': 'off',
      // Direct `hasOwnProperty` usage is deliberate in the bundle.
      'no-prototype-builtins': 'off',
    },
  },
  {
    // Vendored engine code: the wllama bundle, the Paradee TTS modules and
    // the sanoASR worker/engine under src/vendor/, plus the worklet/resampler
    // served as-is from public/vendor/. All are shipped unmodified from their
    // pinned upstreams (docs/INTEGRATION_PLAN.md §2.4 — the only changes are
    // the line-level patches recorded in scripts/vendor.mjs), so we do not
    // police third-party style. The exemptions mirror the Tetris bundle above
    // and add the rules esbuild output and phoneme/IPA regexes trip on.
    // Our hand-written .d.ts files next to them are NOT matched by this glob —
    // they are .ts files and must satisfy every rule above.
    files: ['src/vendor/**/*.{js,mjs}', 'public/vendor/**/*.js'],
    rules: {
      // The bundles target browsers/worklets without Node/TS context: browser
      // globals (and a few Node globals in the emscripten glue) are
      // undeclared to ESLint's parser config.
      'no-undef': 'off',
      // Intentional expression-only statements in engine/worker code.
      '@typescript-eslint/no-unused-expressions': 'off',
      // Unused parameters are part of the vendored call signatures.
      '@typescript-eslint/no-unused-vars': 'off',
      // Intentional empty catch blocks guard optional teardown paths.
      'no-empty': 'off',
      // Assignments followed by reassignment appear in state machines.
      'no-useless-assignment': 'off',
      // `const self = this;` closures are the engines' pattern.
      '@typescript-eslint/no-this-alias': 'off',
      // Large numeric literals are model/vocab constants.
      'no-loss-of-precision': 'off',
      // Regexes matching control chars parse audio/phoneme data.
      'no-control-regex': 'off',
      // Direct `hasOwnProperty` usage is deliberate in the bundles.
      'no-prototype-builtins': 'off',
      // IPA/phoneme regexes escape characters on purpose.
      'no-useless-escape': 'off',
      // Combining marks inside character classes are intended (eSpeak ties).
      'no-misleading-character-class': 'off',
      // esbuild's `while ((x = f()))` loop idiom.
      'no-cond-assign': 'off',
      // esbuild helper output redeclares internal names.
      'no-redeclare': 'off',
      // esbuild's __async generator wrappers never yield directly.
      'require-yield': 'off',
      // Vendored code ships @ts-ignore comments from its own source.
      '@typescript-eslint/ban-ts-comment': 'off',
      // Rethrow-in-finally patterns in engine teardown paths.
      'no-unsafe-finally': 'off',
    },
  },
);