// The tokenizer: turns one input line into words and operators. A word is a
// sequence of parts — literal text (with backslash escapes; single quotes are
// fully literal) and `$VAR` references, which the executor expands later.
// Double quotes protect everything except `$VAR` expansion and backslash
// escapes; a `$VAR` inside double quotes never word-splits.
//
// Operators: `|` (pipe), `&&` (and-list), `||` (or-list), `;` (separator),
// `>` (truncate redirect), `>>` (append redirect).

import { ShellError } from './errors';

export type WordPart =
  | { kind: 'text'; text: string }
  | { kind: 'var'; name: string; /** True when the `$VAR` sat inside double quotes: never word-split. */ quoted: boolean };

export interface WordToken {
  kind: 'word';
  parts: WordPart[];
}

export type OpToken =
  | { kind: 'op'; op: '|' }
  | { kind: 'op'; op: '&&' }
  | { kind: 'op'; op: '||' }
  | { kind: 'op'; op: ';' }
  | { kind: 'op'; op: '>' }
  | { kind: 'op'; op: '>>' };

export type Token = WordToken | OpToken;

const WS = new Set([' ', '\t', '\n', '\r']);
const VAR_HEAD = /^[A-Za-z_][A-Za-z0-9_]*/;

/** Append parts to the word being built, coalescing adjacent text parts. */
function appendParts(parts: WordPart[], sub: WordPart[]): void {
  for (const part of sub) {
    const last = parts[parts.length - 1];
    if (last !== undefined && last.kind === 'text' && part.kind === 'text') last.text += part.text;
    else parts.push(part);
  }
}

/** Tokenize one shell input line. Throws ShellError on malformed input. */
export function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  /** The word currently being built; null between words. */
  let parts: WordPart[] | null = null;
  /** True once the current word has started (even if it turns out empty). */
  let started = false;

  const flushWord = (): void => {
    if (started && parts !== null) tokens.push({ kind: 'word', parts });
    started = false;
    parts = null;
  };
  /** The word being built, creating it on demand. */
  const word = (): WordPart[] => {
    started = true;
    if (parts === null) parts = [];
    return parts;
  };

  while (i < input.length) {
    const ch = input[i] ?? '';
    if (WS.has(ch)) {
      flushWord();
      i += 1;
      continue;
    }
    // ---------------------------------------------------------- operators
    if (ch === '|') {
      flushWord();
      if (input[i + 1] === '|') {
        tokens.push({ kind: 'op', op: '||' });
        i += 2;
      } else {
        tokens.push({ kind: 'op', op: '|' });
        i += 1;
      }
      continue;
    }
    if (ch === '&') {
      flushWord();
      if (input[i + 1] === '&') {
        tokens.push({ kind: 'op', op: '&&' });
        i += 2;
      } else {
        throw new ShellError('syntax error near unexpected token "&" (use "&&")');
      }
      continue;
    }
    if (ch === ';') {
      flushWord();
      tokens.push({ kind: 'op', op: ';' });
      i += 1;
      continue;
    }
    if (ch === '>') {
      flushWord();
      if (input[i + 1] === '>') {
        tokens.push({ kind: 'op', op: '>>' });
        i += 2;
      } else {
        tokens.push({ kind: 'op', op: '>' });
        i += 1;
      }
      continue;
    }
    // ------------------------------------------------------------- quotes
    if (ch === '\\') {
      const next = input[i + 1];
      if (next === undefined) throw new ShellError('syntax error: trailing backslash');
      appendParts(word(), [{ kind: 'text', text: next }]);
      i += 2;
      continue;
    }
    if (ch === '\'') {
      let j = i + 1;
      let literal = '';
      for (;;) {
        if (j >= input.length) throw new ShellError('syntax error: unterminated single quote');
        const c = input[j] ?? '';
        if (c === '\'') break;
        literal += c;
        j += 1;
      }
      // Always start the word, even for '' — an empty quoted argument is a
      // real argument (POSIX), so `echo ""` must not lose it.
      appendParts(word(), [{ kind: 'text', text: literal }]);
      i = j + 1;
      continue;
    }
    if (ch === '"') {
      const sub: WordPart[] = [];
      let literal = '';
      let j = i + 1;
      // Scan to the closing quote; running off the end is unterminated.
      for (;;) {
        if (j >= input.length) throw new ShellError('syntax error: unterminated double quote');
        const c = input[j] ?? '';
        if (c === '"') break;
        if (c === '\\') {
          const next = input[j + 1];
          if (next === undefined) throw new ShellError('syntax error: trailing backslash');
          literal += next;
          j += 2;
          continue;
        }
        if (c === '$') {
          const match = VAR_HEAD.exec(input.slice(j + 1));
          if (match !== null) {
            if (literal !== '') sub.push({ kind: 'text', text: literal });
            sub.push({ kind: 'var', name: match[0], quoted: true });
            literal = '';
            j += 1 + match[0].length;
            continue;
          }
          literal += '$';
          j += 1;
          continue;
        }
        literal += c;
        j += 1;
      }
      // Keep empty content as a real (empty) text part, matching single quotes:
      // `echo ""` must not lose the argument.
      if (sub.length === 0 || literal !== '') sub.push({ kind: 'text', text: literal });
      appendParts(word(), sub);
      i = j + 1;
      continue;
    }
    // -------------------------------------------------------- variables
    if (ch === '$') {
      const match = VAR_HEAD.exec(input.slice(i + 1));
      if (match !== null) {
        appendParts(word(), [{ kind: 'var', name: match[0], quoted: false }]);
        i += 1 + match[0].length;
        continue;
      }
      appendParts(word(), [{ kind: 'text', text: '$' }]);
      i += 1;
      continue;
    }
    // ----------------------------------------------------------- literals
    appendParts(word(), [{ kind: 'text', text: ch }]);
    i += 1;
  }
  flushWord();
  return tokens;
}