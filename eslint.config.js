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
    // browser-oriented rules must not police.
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      globals: { process: 'readonly', console: 'readonly' },
    },
    rules: {
      'no-console': 'off',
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
);