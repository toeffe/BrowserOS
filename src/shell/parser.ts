// The parser: tokens → an AST the executor walks.
//
//   program    := pipeline (connector pipeline)*      connectors: ; && ||
//   pipeline   := command (| command)*
//   command    := (word | redirect)+
//   redirect   := > word | >> word
//
// A statement remembers the connector that precedes it (null for the first),
// so the executor can implement `&&` / `||` short-circuiting. A trailing
// connector with nothing after it is allowed (the tail simply does nothing);
// a command must have at least one word or redirect.

import { ShellError } from './errors';
import { tokenize } from './tokenizer';
import type { Token, WordToken } from './tokenizer';

export type { Token, WordToken };

export interface Redirect {
  op: '>' | '>>';
  /** The redirect target; expanded (and required to be exactly one word) at run time. */
  target: WordToken;
}

export interface Command {
  words: WordToken[];
  redirects: Redirect[];
}

export interface Pipeline {
  commands: Command[];
}

export interface Statement {
  /** How this statement relates to the previous one; null for the first. */
  before: ';' | '&&' | '||' | null;
  pipeline: Pipeline;
}

export interface Program {
  statements: Statement[];
}

/** Parse one input line into a Program. Throws ShellError on syntax errors. */
export function parse(input: string): Program {
  const tokens = tokenize(input);
  const statements: Statement[] = [];
  let pos = 0;
  let connector: ';' | '&&' | '||' | null = null;

  const peek = (): Token | undefined => tokens[pos];
  const take = (): Token | undefined => {
    const token = tokens[pos];
    pos += 1;
    return token;
  };

  /** Parse one command: words and redirects in any order, at least one. */
  const parseCommand = (): Command => {
    const words: WordToken[] = [];
    const redirects: Redirect[] = [];
    for (;;) {
      const token = peek();
      if (token === undefined) break;
      if (token.kind === 'word') {
        take();
        words.push(token);
        continue;
      }
      if (token.op === '>' || token.op === '>>') {
        const op = token.op;
        take();
        const target = take();
        if (target === undefined || target.kind !== 'word') {
          throw new ShellError(`syntax error: "${op}" needs a file name`);
        }
        redirects.push({ op, target });
        continue;
      }
      // '|', ';', '&&', '||': this command ends here; the pipeline or
      // statement level decides what comes next.
      break;
    }
    if (words.length === 0 && redirects.length === 0) throw new ShellError('syntax error: empty command');
    return { words, redirects };
  };

  /** Parse one pipeline: commands joined by `|`. */
  const parsePipeline = (): Pipeline => {
    const commands = [parseCommand()];
    for (;;) {
      const token = peek();
      if (token === undefined || token.kind !== 'op' || token.op !== '|') break;
      take();
      commands.push(parseCommand());
    }
    return { commands };
  };

  if (peek() === undefined) return { statements: [] };
  // A leading pipe has nothing to pipe from: reject it here, before any
  // command parsing.
  const firstToken = peek()!;
  if (firstToken.kind === 'op' && firstToken.op === '|') {
    throw new ShellError('syntax error near unexpected token "|"');
  }
  for (;;) {
    const pipeline = parsePipeline();
    statements.push({ before: connector, pipeline });
    const token = peek();
    if (token === undefined) break;
    if (token.kind !== 'op' || (token.op !== ';' && token.op !== '&&' && token.op !== '||')) {
      throw new ShellError('syntax error: unexpected token');
    }
    connector = token.op;
    take();
    // After a connector only a command may follow; another operator is a
    // syntax error, EOF just ends the program.
    const next = peek();
    if (next === undefined) break;
    if (next.kind === 'op') throw new ShellError(`syntax error near unexpected token "${next.op}"`);
  }
  return { statements };
}