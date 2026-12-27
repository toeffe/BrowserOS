// The executor: walks a parsed Program and runs it. Every syscall goes
// through `env.call` — an untyped facade the host (the terminal worker)
// supplies — so the same engine works for the terminal app and for any
// future automation caller. Result shapes are validated at each use site.
//
// Semantics (deliberately simple, deterministic, POSIX-flavoured):
// - `;` / `&&` / `||` short-circuit on the previous statement's success.
// - Pipelines run stage by stage; each stage's stdout (trailing newline
//   trimmed) becomes the next stage's stdin. A failing stage fails the
//   pipeline; intermediate output of a failed pipeline is discarded.
// - `>` / `>>` capture the command's stdout and write it with fs.write /
//   fs.append. Targets are expanded before the command runs; a bad target
//   means the command never runs. When several redirects are given, the
//   last one wins.
// - `$VAR` expansion: unquoted variables word-split on whitespace and an
//   unquoted variable that expands to nothing removes the whole word;
//   quoted ones never split. `NAME=value` at the start of a line is an
//   assignment; `set` reads/writes the same store.
// - Built-ins return `false` for a non-zero exit status (grep with no
//   matches); everything else is successful.

import { SyscallError } from '../kernel/errors';
import type { DirEntry, ProcessInfo } from '../kernel/syscalls';
import { basename, joinPath, normalizePath } from '../fs/paths';
import { ShellError } from './errors';
import { parse } from './parser';
import type { Command, Program, Redirect, Statement, WordToken } from './parser';

const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const VALID_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_HISTORY = 500;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Resolve a possibly-relative path against the current working directory. */
export function resolvePath(cwd: string, input: string): string {
  return input.startsWith('/') ? normalizePath(input) : joinPath(cwd, input);
}

/** What a built-in does with the command it was given. */
export interface BuiltinContext {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  /** This command's stdin: the previous pipeline stage's output, or ''. */
  readonly stdin: string;
}

/**
 * A built-in. Return `false` for a non-zero exit status (used by `&&`/`||`);
 * `void`/`true` means success. Throw ShellError or SyscallError for runtime
 * complaints — the executor renders them and keeps the shell usable.
 */
export type Builtin = (args: string[], ctx: BuiltinContext) => Promise<boolean | void> | boolean | void;

export interface ExecEnv {
  /** Invoke a kernel syscall. The result shape must be validated by the caller. */
  readonly call: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  /** Home directory: `cd` with no argument goes here. */
  readonly home: string;
  /** Starting variables (copied; the shell owns its own store from here on). */
  readonly vars?: Readonly<Record<string, string>>;
  /** Append a command line to the persisted history (called before parsing). */
  readonly remember: (line: string) => void;
  /** Ask the host to quit the terminal (the `exit` built-in). */
  readonly exit: () => void;
}

export interface ExecIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

/** Narrow an unknown syscall reply to an object (defensive; the kernel is trusted). */
function expectObject(value: unknown, method: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object') {
    throw new ShellError(`malformed reply from "${method}"`);
  }
  return value as Record<string, unknown>;
}

/** Read a required field out of a syscall reply. */
function field<T>(reply: Record<string, unknown>, key: string, method: string): T {
  const found = reply[key];
  if (found === undefined) throw new ShellError(`malformed reply from "${method}" (missing "${key}")`);
  return found as T;
}

export class Shell {
  private readonly env: ExecEnv;
  private readonly io: ExecIo;
  private readonly builtins: Map<string, Builtin>;
  private readonly vars: Record<string, string>;
  private readonly historyList: string[] = [];
  private cwd: string;

  constructor(env: ExecEnv, io: ExecIo, cwd = '/home/user') {
    this.env = env;
    this.io = io;
    this.cwd = cwd;
    this.vars = { ...env.vars };
    this.builtins = new Map();
    for (const [name, fn] of Object.entries(this.makeBuiltins())) {
      this.builtins.set(name, fn);
    }
  }

  get currentDir(): string {
    return this.cwd;
  }

  /** The command history, oldest first (the prompt and `history` read this). */
  get entries(): readonly string[] {
    return this.historyList;
  }

  /** The built-in command names, in registration order (tab completion). */
  get commands(): readonly string[] {
    return [...this.builtins.keys()];
  }

  /**
   * Seed the history from a persisted store (the terminal does this at boot).
   * These lines already ran elsewhere, so `env.remember` is deliberately
   * skipped — seeding would otherwise rewrite them straight back to disk.
   */
  seedHistory(lines: readonly string[]): void {
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed !== '') this.historyList.push(trimmed);
    }
    if (this.historyList.length > MAX_HISTORY) {
      this.historyList.splice(0, this.historyList.length - MAX_HISTORY);
    }
  }

  /** Run one input line. Errors surface on stderr; the shell stays usable. */
  async runLine(line: string, io: ExecIo = this.io): Promise<void> {
    const trimmed = line.trim();
    if (trimmed === '') return;
    this.historyList.push(trimmed);
    if (this.historyList.length > MAX_HISTORY) this.historyList.shift();
    this.env.remember(trimmed);
    let program: Program;
    try {
      program = parse(line);
    } catch (error) {
      this.renderError(error, io, 'sh');
      return;
    }
    // Expansion and redirects can throw before/around invocation; the shell
    // must survive any single bad line.
    try {
      await this.runProgram(program, io);
    } catch (error) {
      this.renderError(error, io, 'sh');
    }
  }

  // ------------------------------------------------------------- program

  private async runProgram(program: Program, io: ExecIo): Promise<void> {
    let ok = true;
    for (const statement of program.statements) {
      const before = statement.before;
      if (before === '&&' && !ok) continue;
      if (before === '||' && ok) continue;
      ok = await this.runStatement(statement, io);
    }
  }

  private async runStatement(statement: Statement, io: ExecIo): Promise<boolean> {
    const commands = statement.pipeline.commands;
    if (commands.length === 1) return await this.runCommand(commands[0]!, '', io);
    // Pipeline: stages run in order; each stage's stdout (trailing newline
    // trimmed) feeds the next stage's stdin. Intermediate output is pipe
    // buffer, never visible; a failing stage fails the pipeline.
    let stdin = '';
    let ok = true;
    for (let index = 0; index < commands.length; index += 1) {
      const command = commands[index]!;
      const isLast = index === commands.length - 1;
      const stageBuffer: string[] = [];
      const stage: ExecIo = isLast ? io : { out: (text) => void stageBuffer.push(text), err: io.err };
      ok = await this.runCommand(command, stdin, stage);
      if (!ok) break;
      stdin = isLast ? '' : stageBuffer.join('').replace(/\n$/, '');
    }
    return ok;
  }

  private async runCommand(command: Command, stdin: string, io: ExecIo): Promise<boolean> {
    // Redirect targets are expanded before the command runs — a bad target
    // means the command never runs (POSIX). Only the last redirect is honoured.
    const redirect = command.redirects[command.redirects.length - 1];
    const target = await this.expandRedirectTarget(redirect);
    const words = await this.expandWords(command.words);
    const capture: string[] = [];
    const sink: ExecIo = target === undefined ? io : { out: (text) => void capture.push(text), err: io.err };
    const ctx: BuiltinContext = { out: sink.out, err: sink.err, stdin };
    const ok = await this.invoke(words[0], words.slice(1), ctx);
    if (redirect === undefined || target === undefined) return ok;
    try {
      await this.writeRedirect(redirect.op, target, capture.join(''));
    } catch (error) {
      this.renderError(error, io, words[0] ?? 'sh');
      return false;
    }
    return ok;
  }

  // ---------------------------------------------------------- expansion

  /** Expand every word into its final strings (unquoted variables split). */
  private async expandWords(words: readonly WordToken[]): Promise<string[]> {
    const out: string[] = [];
    for (const word of words) out.push(...this.expandWord(word));
    return out;
  }

  /**
   * Expand one word into zero or more strings. An unquoted variable that
   * expands to nothing and is the word's only content removes the word
   * entirely; anything quoted never splits.
   */
  private expandWord(word: WordToken): string[] {
    let text = '';
    let hasUnquotedVar = false;
    let hasLiteral = false;
    for (const part of word.parts) {
      if (part.kind === 'text') {
        text += part.text;
        hasLiteral = true;
        continue;
      }
      const value = this.vars[part.name] ?? '';
      if (part.quoted) text += value;
      else {
        hasUnquotedVar = true;
        text += value;
      }
    }
    if (!hasUnquotedVar) return [text];
    const pieces = text.split(/[ \t]+/).filter((piece) => piece !== '');
    if (pieces.length === 0 && !hasLiteral) return []; // the word vanishes
    return pieces;
  }

  /** Expand a redirect target; it must yield exactly one path. */
  private async expandRedirectTarget(redirect: Redirect | undefined): Promise<string | undefined> {
    if (redirect === undefined) return undefined;
    const words = await this.expandWords([redirect.target]);
    if (words.length !== 1) throw new ShellError(`"${redirect.op}" needs exactly one file name`);
    return resolvePath(this.cwd, words[0]!);
  }

  private async writeRedirect(op: '>' | '>>', target: string, text: string): Promise<void> {
    const bytes = encoder.encode(text);
    await this.env.call(op === '>' ? 'fs.write' : 'fs.append', { path: target, data: bytes });
  }

  // ---------------------------------------------------------- invocation

  private async invoke(name: string | undefined, args: string[], ctx: BuiltinContext): Promise<boolean> {
    // Assignment line: NAME=VALUE, optionally followed by another command.
    if (name !== undefined && ASSIGN_RE.test(name)) {
      const eq = name.indexOf('=');
      const varName = name.slice(0, eq);
      if (!VALID_NAME_RE.test(varName)) throw new ShellError(`invalid variable name "${varName}"`);
      this.vars[varName] = name.slice(eq + 1);
      if (args.length === 0) return true;
      return await this.invoke(args[0], args.slice(1), ctx);
    }
    // Redirect-only command: the capture already holds '' — nothing to run.
    if (name === undefined || name === '') return true;
    const builtin = this.builtins.get(name);
    if (builtin === undefined) {
      ctx.err(`sh: ${name}: command not found`);
      return false;
    }
    try {
      const result = await builtin(args, ctx);
      return result === undefined || result;
    } catch (error) {
      this.renderError(error, ctx, name);
      return false;
    }
  }

  private renderError(error: unknown, io: ExecIo, name: string): void {
    if (error instanceof ShellError) {
      io.err(`sh: ${error.message}`);
      return;
    }
    if (error instanceof SyscallError) {
      io.err(`${name}: ${error.message}`);
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    io.err(`sh: ${name}: ${message}`);
  }

  // ------------------------------------------------------------ builtins

  private makeBuiltins(): Record<string, Builtin> {
    const readFile = async (path: string): Promise<string> => {
      const reply = expectObject(await this.env.call('fs.read', { path }), 'fs.read');
      return decoder.decode(field<Uint8Array>(reply, 'data', 'fs.read'));
    };
    const statOf = async (path: string): Promise<Record<string, unknown>> =>
      expectObject(await this.env.call('fs.stat', { path }), 'fs.stat');

    return {
      help: (_args, ctx) => {
        ctx.out(
          'NovaOS shell built-ins:\n' +
          '  help                 show this help\n' +
          '  pwd                  print the working directory\n' +
          '  cd [dir]             change directory (no argument: home)\n' +
          '  ls [path...]         list a directory (or print a file name)\n' +
          '  cat file...          print file contents (no argument: stdin)\n' +
          '  mkdir [-p] dir...    make directories (-p creates parents)\n' +
          '  rm [-r] path...      remove files (-r recurses into directories)\n' +
          '  mv src dest          move or rename\n' +
          '  cp src dest          copy a file\n' +
          '  echo words...        print words\n' +
          '  grep pat [file...]   search lines with a regular expression (no file: stdin)\n' +
          '  ps                   list processes\n' +
          '  kill [-9] pid...     signal a process (-9 forces)\n' +
          '  spin                 start a CPU-bound spin process (no window)\n' +
          '  touch file...        create missing files\n' +
          '  clear                clear the screen\n' +
          '  history              show command history\n' +
          '  set [NAME=VALUE]     show or set shell variables\n' +
          '  exit                 quit the terminal\n',
        );
      },

      pwd: (_args, ctx) => {
        ctx.out(`${this.cwd}\n`);
      },

      cd: async (args) => {
        const target = args.length === 0 ? this.env.home : resolvePath(this.cwd, args[0]!);
        const meta = await statOf(target);
        if (meta['type'] !== 'dir') throw new SyscallError('ENOTDIR', `"${target}" is not a directory`);
        this.cwd = target;
      },

      ls: async (args, ctx) => {
        const paths = args.length === 0 ? [this.cwd] : args.map((arg) => resolvePath(this.cwd, arg));
        const showHeaders = paths.length > 1;
        for (const path of paths) {
          const meta = await statOf(path);
          if (showHeaders) ctx.out(`${path}:\n`);
          if (meta['type'] === 'file') {
            ctx.out(`${basename(path)}\n`);
            continue;
          }
          const reply = expectObject(await this.env.call('fs.readdir', { path }), 'fs.readdir');
          const entries = field<DirEntry[]>(reply, 'entries', 'fs.readdir');
          entries.sort((a, b) => a.name.localeCompare(b.name));
          for (const entry of entries) {
            ctx.out(`${entry.name}${entry.type === 'dir' ? '/' : ''}\n`);
          }
        }
      },

      cat: async (args, ctx) => {
        if (args.length === 0) {
          // Pipeline stdin had its trailing newline trimmed; restore it so
          // `echo hi | cat` still ends the line.
          const text = ctx.stdin;
          ctx.out(text === '' || text.endsWith('\n') ? text : `${text}\n`);
          return;
        }
        for (const arg of args) ctx.out(await readFile(resolvePath(this.cwd, arg)));
      },

      mkdir: async (args) => {
        let recursive = false;
        const dirs: string[] = [];
        for (const arg of args) {
          if (arg === '-p' || arg === '-r') recursive = true;
          else dirs.push(resolvePath(this.cwd, arg));
        }
        if (dirs.length === 0) throw new ShellError('usage: mkdir [-p] dir...');
        for (const dir of dirs) await this.env.call('fs.mkdir', { path: dir, recursive });
      },

      rm: async (args) => {
        let recursive = false;
        const targets: string[] = [];
        for (const arg of args) {
          if (arg === '-r' || arg === '-R') recursive = true;
          else targets.push(resolvePath(this.cwd, arg));
        }
        if (targets.length === 0) throw new ShellError('usage: rm [-r] path...');
        for (const path of targets) {
          const meta = await statOf(path);
          if (meta['type'] === 'dir') await this.env.call('fs.rmdir', { path, recursive });
          else await this.env.call('fs.unlink', { path });
        }
      },

      mv: async (args) => {
        if (args.length !== 2) throw new ShellError('usage: mv src dest');
        await this.env.call('fs.rename', { from: resolvePath(this.cwd, args[0]!), to: resolvePath(this.cwd, args[1]!) });
      },

      cp: async (args) => {
        if (args.length !== 2) throw new ShellError('usage: cp src dest');
        await this.env.call('fs.copy', { from: resolvePath(this.cwd, args[0]!), to: resolvePath(this.cwd, args[1]!) });
      },

      echo: (args, ctx) => {
        ctx.out(`${args.join(' ')}\n`);
      },

      grep: async (args, ctx) => {
        if (args.length === 0) throw new ShellError('usage: grep pattern [file...]');
        const pattern = args[0]!;
        let regexp: RegExp;
        try {
          regexp = new RegExp(pattern);
        } catch {
          throw new ShellError(`grep: invalid regular expression "${pattern}"`);
        }
        // One arg = the pattern, stdin is the source; more args = files
        // (each line gets a "name:" prefix, like real grep).
        const sources: { label: string; text: string }[] = [];
        if (args.length === 1) {
          sources.push({ label: '', text: ctx.stdin });
        } else {
          for (const file of args.slice(1)) {
            const path = resolvePath(this.cwd, file);
            sources.push({ label: `${basename(path)}:`, text: await readFile(path) });
          }
        }
        let matched = false;
        for (const source of sources) {
          for (const line of source.text.split('\n')) {
            if (regexp.test(line)) {
              ctx.out(`${source.label}${line}\n`);
              matched = true;
            }
          }
        }
        return matched; // no matches: non-zero status, so `&&` sees a failure
      },

      ps: async (_args, ctx) => {
        const reply = expectObject(await this.env.call('proc.ps', {}), 'proc.ps');
        const processes = field<ProcessInfo[]>(reply, 'processes', 'proc.ps');
        ctx.out('  PID  NAME        STATE\n');
        for (const info of processes) {
          ctx.out(`${String(info.pid).padStart(5, ' ')}  ${info.name.padEnd(11, ' ')}  ${info.state}\n`);
        }
      },

      kill: async (args) => {
        let signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM';
        const pids: number[] = [];
        for (const arg of args) {
          if (arg === '-9' || arg === '-KILL' || arg === '-SIGKILL') signal = 'SIGKILL';
          else if (arg === '-TERM' || arg === '-SIGTERM' || arg === '-1') signal = 'SIGTERM';
          else {
            const pid = Number.parseInt(arg, 10);
            if (!Number.isInteger(pid) || pid <= 0) throw new ShellError(`kill: "${arg}" is not a pid`);
            pids.push(pid);
          }
        }
        if (pids.length === 0) throw new ShellError('usage: kill [-9] pid...');
        for (const pid of pids) await this.env.call('proc.kill', { pid, signal });
      },

      spin: async (_args, ctx) => {
        const reply = expectObject(await this.env.call('proc.spawn', { appId: 'spin' }), 'proc.spawn');
        const pid = field<number>(reply, 'pid', 'proc.spawn');
        ctx.out(`spin started (pid ${String(pid)})\n`);
      },

      touch: async (args) => {
        if (args.length === 0) throw new ShellError('usage: touch file...');
        for (const arg of args) {
          const path = resolvePath(this.cwd, arg);
          try {
            await statOf(path); // exists: no-op (the VFS has no utime)
          } catch (error) {
            if (error instanceof SyscallError && error.code === 'ENOENT') {
              await this.env.call('fs.write', { path, data: new Uint8Array(0) });
            } else throw error;
          }
        }
      },

      clear: (_args, ctx) => {
        // The form feed is the protocol: the terminal glue clears on seeing it.
        ctx.out('\x0c');
      },

      exit: () => {
        this.env.exit();
      },

      history: (_args, ctx) => {
        this.historyList.forEach((line, index) => {
          ctx.out(`${String(index + 1).padStart(4, ' ')}  ${line}\n`);
        });
      },

      set: (args, ctx) => {
        if (args.length === 0) {
          for (const name of Object.keys(this.vars).sort()) ctx.out(`${name}=${this.vars[name] ?? ''}\n`);
          return;
        }
        const first = args[0]!;
        const eq = first.indexOf('=');
        if (eq === -1) {
          const value = this.vars[first];
          if (value === undefined) throw new ShellError(`set: ${first} is not set`);
          ctx.out(`${value}\n`);
          return;
        }
        const name = first.slice(0, eq);
        if (!VALID_NAME_RE.test(name)) throw new ShellError(`set: invalid variable name "${name}"`);
        this.vars[name] = first.slice(eq + 1);
      },
    };
  }
}
