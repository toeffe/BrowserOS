// Shell engine tests: the tokenizer (quoting, escapes, operators, $VAR),
// the parser (AST shape, connectors, redirects, syntax errors) and the
// executor (built-ins, pipelines, expansion, short-circuiting, redirects)
// running against an in-memory fake kernel that mimics the VFS error
// vocabulary.

import { describe, expect, it } from 'vitest';
import { SyscallError } from '../kernel/errors';
import { basename, dirname } from '../fs/paths';
import { ShellError } from './errors';
import { parse } from './parser';
import { tokenize } from './tokenizer';
import type { Token, WordToken } from './tokenizer';
import { resolvePath, Shell } from './executor';
import type { ExecIo } from './executor';

const decoder = new TextDecoder();
const encoder = new TextEncoder();

// ------------------------------------------------------------ helpers

/** Render a word token back to source-ish form for assertions. */
function renderWord(word: WordToken): string {
  return word.parts.map((part) => (part.kind === 'text' ? part.text : `$${part.name}`)).join('');
}

/** The word tokens of one line, in order. */
function wordsOf(line: string): string[] {
  return tokenize(line).filter((token): token is WordToken => token.kind === 'word').map(renderWord);
}

function expectSyntaxError(input: string, fragment: string): void {
  expect(() => parse(input)).toThrow(ShellError);
  try {
    parse(input);
    expect.unreachable('parse should have thrown');
  } catch (error) {
    expect(error instanceof ShellError).toBe(true);
    expect((error as ShellError).message).toContain(fragment);
  }
}

// --------------------------------------------------------- fake kernel

interface FakeProcess {
  pid: number;
  name: string;
  owner: string;
  state: 'running';
  startedAt: number;
  permissions: [];
}

/**
 * An in-memory stand-in for the kernel's fs/proc syscalls. Mimics the real
 * error vocabulary (ENOENT for missing paths/parents, EBUSY for rmdir on a
 * non-empty directory) so the executor's rendering paths are exercised.
 */
class FakeKernel {
  readonly dirs = new Set<string>(['/', '/home', '/home/user', '/tmp']);
  readonly files = new Map<string, string>();
  readonly remembered: string[] = [];
  readonly spawned: string[] = [];
  readonly killed: { pid: number; signal: string }[] = [];
  exits = 0;

  readonly processes: FakeProcess[] = [
    { pid: 1, name: 'Nova', owner: 'user', state: 'running', startedAt: 0, permissions: [] },
  ];

  constructor() {
    this.files.set('/home/user/notes.txt', 'alpha\nbeta\ngamma\n');
    this.dirs.add('/home/user/subdir');
    this.files.set('/home/user/subdir/inner.txt', 'inner\n');
  }

  private metaOf(path: string, isDir: boolean): Record<string, unknown> {
    return {
      type: isDir ? 'dir' : 'file',
      size: isDir ? 0 : (this.files.get(path)?.length ?? 0),
      mtime: 0,
      mode: isDir ? '755' : '644',
      owner: 'user',
    };
  }

  private requireFile(path: string): string {
    const data = this.files.get(path);
    if (data === undefined) throw new SyscallError('ENOENT', `no such file: "${path}"`);
    return data;
  }

  private requireDir(path: string): void {
    if (!this.dirs.has(path)) throw new SyscallError('ENOENT', `no such directory: "${path}"`);
  }

  /** Direct children of a directory: files and subdirs, by name. */
  private childrenOf(path: string): string[] {
    const prefix = path === '/' ? '/' : `${path}/`;
    const names = new Set<string>();
    for (const file of this.files.keys()) {
      if (file.startsWith(prefix) && !file.slice(prefix.length).includes('/')) names.add(basename(file));
    }
    for (const dir of this.dirs) {
      if (dir.startsWith(prefix) && dir !== path && !dir.slice(prefix.length).includes('/')) names.add(basename(dir));
    }
    return [...names];
  }

  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    const path = typeof params['path'] === 'string' ? params['path'] : '';
    switch (method) {
      case 'fs.stat': {
        if (this.dirs.has(path)) return this.metaOf(path, true);
        if (this.files.has(path)) return this.metaOf(path, false);
        throw new SyscallError('ENOENT', `no such file or directory: "${path}"`);
      }
      case 'fs.read': {
        const data = this.requireFile(path);
        return { data: encoder.encode(data), meta: this.metaOf(path, false) };
      }
      case 'fs.readdir': {
        this.requireDir(path);
        const entries = this.childrenOf(path).map((name) => {
          const child = path === '/' ? `/${name}` : `${path}/${name}`;
          const isDir = this.dirs.has(child);
          return { name, type: isDir ? 'dir' : 'file', size: this.metaOf(child, isDir)['size'] as number, mtime: 0 };
        });
        return { entries };
      }
      case 'fs.write': {
        const parent = dirname(path);
        if (!this.dirs.has(parent)) throw new SyscallError('ENOENT', `parent "${parent}" does not exist`);
        const data = params['data'];
        this.files.set(path, decoder.decode(data instanceof Uint8Array ? data : encoder.encode(String(data))));
        return { ok: true };
      }
      case 'fs.append': {
        const parent = dirname(path);
        if (!this.dirs.has(parent)) throw new SyscallError('ENOENT', `parent "${parent}" does not exist`);
        const previous = this.files.get(path) ?? '';
        const data = params['data'];
        this.files.set(path, previous + decoder.decode(data instanceof Uint8Array ? data : encoder.encode(String(data))));
        return { ok: true };
      }
      case 'fs.mkdir': {
        const recursive = params['recursive'] === true;
        if (!recursive && !this.dirs.has(dirname(path))) {
          throw new SyscallError('ENOENT', `parent "${dirname(path)}" does not exist`);
        }
        this.dirs.add(path);
        return { ok: true };
      }
      case 'fs.rmdir': {
        this.requireDir(path);
        const children = this.childrenOf(path);
        if (children.length > 0 && params['recursive'] !== true) {
          throw new SyscallError('EBUSY', `directory "${path}" is not empty`);
        }
        for (const dir of [...this.dirs]) {
          if (dir === path || dir.startsWith(`${path}/`)) this.dirs.delete(dir);
        }
        for (const file of [...this.files.keys()]) {
          if (file === path || file.startsWith(`${path}/`)) this.files.delete(file);
        }
        return { ok: true };
      }
      case 'fs.unlink': {
        this.requireFile(path);
        this.files.delete(path);
        return { ok: true };
      }
      case 'fs.rename': {
        const from = typeof params['from'] === 'string' ? params['from'] : '';
        const to = typeof params['to'] === 'string' ? params['to'] : '';
        const isDir = this.dirs.has(from);
        const isFile = this.files.has(from);
        if (!isDir && !isFile) throw new SyscallError('ENOENT', `no such file or directory: "${from}"`);
        if (!this.dirs.has(dirname(to))) throw new SyscallError('ENOENT', `parent "${dirname(to)}" does not exist`);
        if (isDir) {
          for (const dir of [...this.dirs]) {
            if (dir === from || dir.startsWith(`${from}/`)) {
              this.dirs.delete(dir);
              this.dirs.add(to + dir.slice(from.length));
            }
          }
          for (const file of [...this.files.keys()]) {
            if (file === from || file.startsWith(`${from}/`)) {
              const data = this.requireFile(file);
              this.files.delete(file);
              this.files.set(to + file.slice(from.length), data);
            }
          }
        } else {
          this.files.set(to, this.requireFile(from));
          this.files.delete(from);
        }
        return { ok: true };
      }
      case 'fs.copy': {
        const from = typeof params['from'] === 'string' ? params['from'] : '';
        const to = typeof params['to'] === 'string' ? params['to'] : '';
        const data = this.requireFile(from);
        if (!this.dirs.has(dirname(to))) throw new SyscallError('ENOENT', `parent "${dirname(to)}" does not exist`);
        this.files.set(to, data);
        return { bytes: data.length };
      }
      case 'proc.ps':
        return { processes: this.processes };
      case 'proc.spawn': {
        const appId = typeof params['appId'] === 'string' ? params['appId'] : '';
        this.spawned.push(appId);
        return { pid: 40 + this.spawned.length };
      }
      case 'proc.kill': {
        const pid = typeof params['pid'] === 'number' ? params['pid'] : -1;
        const signal = typeof params['signal'] === 'string' ? params['signal'] : 'SIGTERM';
        this.killed.push({ pid, signal });
        return { ok: true };
      }
      default:
        throw new Error(`fake kernel does not implement "${method}"`);
    }
  }
}

/** Build a Shell wired to a fake kernel, capturing stdout/stderr. */
function makeShell(): {
  shell: Shell;
  kernel: FakeKernel;
  io: ExecIo;
  out: () => string;
  err: () => string;
} {
  const kernel = new FakeKernel();
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const io: ExecIo = {
    out: (text) => void outChunks.push(text),
    err: (text) => void errChunks.push(text),
  };
  const shell = new Shell(
    {
      call: (method, params) => kernel.call(method, params),
      home: '/home/user',
      remember: (line) => void kernel.remembered.push(line),
      exit: () => {
        kernel.exits += 1;
      },
    },
    io,
  );
  return { shell, kernel, io, out: () => outChunks.join(''), err: () => errChunks.join('') };
}

// ------------------------------------------------------------ tokenizer

describe('tokenize', () => {
  it('splits plain words on whitespace', () => {
    expect(wordsOf('echo hi there')).toEqual(['echo', 'hi', 'there']);
  });

  it('keeps single-quoted content fully literal', () => {
    expect(wordsOf("echo 'a  b $X'")).toEqual(['echo', 'a  b $X']);
  });

  it('marks $VAR inside double quotes as quoted and never splits it', () => {
    const tokens = tokenize('echo "a $X b"').filter((token): token is WordToken => token.kind === 'word');
    expect(tokens).toHaveLength(2);
    const quoted = tokens[1];
    expect(quoted?.parts).toEqual([
      { kind: 'text', text: 'a ' },
      { kind: 'var', name: 'X', quoted: true },
      { kind: 'text', text: ' b' },
    ]);
  });

  it('treats an unquoted $VAR as splittable', () => {
    const tokens = tokenize('echo $X tail').filter((token): token is WordToken => token.kind === 'word');
    expect(tokens[0]?.parts).toEqual([{ kind: 'text', text: 'echo' }]);
    expect(tokens[1]?.parts).toEqual([{ kind: 'var', name: 'X', quoted: false }]);
    expect(tokens[2]?.parts).toEqual([{ kind: 'text', text: 'tail' }]);
  });

  it('applies backslash escapes outside and inside double quotes', () => {
    expect(wordsOf('echo a\\*b')).toEqual(['echo', 'a*b']);
    expect(wordsOf('echo "a\\*b"')).toEqual(['echo', 'a*b']);
    expect(wordsOf('echo a\\ b')).toEqual(['echo', 'a b']);
  });

  it('keeps an empty quoted argument as a real (empty) word', () => {
    const tokens = tokenize('echo ""').filter((token): token is WordToken => token.kind === 'word');
    expect(tokens).toHaveLength(2);
    expect(tokens[1]?.parts).toEqual([{ kind: 'text', text: '' }]);
  });

  it('recognises every operator', () => {
    const ops = tokenize('a | b && c || d; e > f >> g').filter((token): token is Token & { op: string } => token.kind === 'op');
    expect(ops.map((token) => token.op)).toEqual(['|', '&&', '||', ';', '>', '>>']);
  });

  it('treats a bare $ or $1 as literal text', () => {
    expect(wordsOf('echo $ $1')).toEqual(['echo', '$', '$1']);
  });

  it('rejects malformed input', () => {
    expect(() => tokenize("echo 'abc")).toThrow(/unterminated single quote/);
    expect(() => tokenize('echo "abc')).toThrow(/unterminated double quote/);
    expect(() => tokenize('echo abc\\')).toThrow(/trailing backslash/);
    expect(() => tokenize('echo a & b')).toThrow(/use "&&"/);
  });
});

// --------------------------------------------------------------- parser

describe('parse', () => {
  it('parses a simple command', () => {
    const program = parse('echo hi');
    expect(program.statements).toHaveLength(1);
    expect(program.statements[0]?.before).toBeNull();
    expect(program.statements[0]?.pipeline.commands[0]?.words.map(renderWord)).toEqual(['echo', 'hi']);
    expect(program.statements[0]?.pipeline.commands[0]?.redirects).toHaveLength(0);
  });

  it('parses an empty line into no statements', () => {
    expect(parse('   ').statements).toHaveLength(0);
  });

  it('tracks statement connectors', () => {
    const program = parse('a ; b && c || d');
    expect(program.statements.map((statement) => statement.before)).toEqual([null, ';', '&&', '||']);
  });

  it('allows a trailing connector', () => {
    expect(parse('echo hi ;').statements).toHaveLength(1);
  });

  it('parses pipelines into multiple commands', () => {
    const program = parse('ls | grep x | cat');
    expect(program.statements[0]?.pipeline.commands).toHaveLength(3);
  });

  it('parses redirects and their targets', () => {
    const program = parse('cat notes.txt > out.txt');
    const redirects = program.statements[0]?.pipeline.commands[0]?.redirects ?? [];
    expect(redirects.map((redirect) => redirect.op)).toEqual(['>']);
    expect(renderWord(redirects[0]?.target ?? { kind: 'word', parts: [] })).toBe('out.txt');
  });

  it('parses append redirects separately from truncate', () => {
    const program = parse('echo more >> log.txt');
    expect(program.statements[0]?.pipeline.commands[0]?.redirects[0]?.op).toBe('>>');
  });

  it('parses words and redirects interleaved', () => {
    const program = parse('echo hi > out.txt');
    const command = program.statements[0]?.pipeline.commands[0];
    expect(command?.words.map(renderWord)).toEqual(['echo', 'hi']);
    expect(command?.redirects).toHaveLength(1);
  });

  it('rejects syntax errors', () => {
    expectSyntaxError('| echo', 'unexpected token');
    expectSyntaxError('echo >', 'needs a file name');
    expectSyntaxError('a && && b', 'unexpected token');
    expectSyntaxError('echo hi ; | grep x', 'unexpected token');
    expectSyntaxError('echo "unterminated', 'unterminated double quote');
  });
});

// ------------------------------------------------------------- resolve

describe('resolvePath', () => {
  it('resolves relative paths against the cwd', () => {
    expect(resolvePath('/home/user', 'notes.txt')).toBe('/home/user/notes.txt');
    expect(resolvePath('/home/user', '../etc/issue')).toBe('/home/etc/issue');
  });

  it('normalizes absolute paths', () => {
    expect(resolvePath('/home/user', '/tmp//x')).toBe('/tmp/x');
    expect(resolvePath('/home/user', '/')).toBe('/');
  });
});

// ------------------------------------------------------------ executor

describe('Shell executor', () => {
  it('runs echo', async () => {
    const { shell, out } = makeShell();
    await shell.runLine('echo hello world');
    expect(out()).toBe('hello world\n');
  });

  it('runs pwd and cd (relative, absolute, home)', async () => {
    const { shell, out } = makeShell();
    await shell.runLine('pwd');
    expect(out()).toBe('/home/user\n');
    await shell.runLine('cd subdir');
    await shell.runLine('pwd');
    expect(out()).toContain('/home/user/subdir\n');
    await shell.runLine('cd /tmp');
    await shell.runLine('pwd');
    expect(out()).toContain('/tmp\n');
    await shell.runLine('cd');
    await shell.runLine('pwd');
    expect(out()).toContain('/home/user\n');
  });

  it('reports cd onto a file', async () => {
    const { shell, err } = makeShell();
    await shell.runLine('cd notes.txt');
    expect(err()).toContain('is not a directory');
  });

  it('lists directories with a trailing slash for subdirs', async () => {
    const { shell, out } = makeShell();
    await shell.runLine('ls');
    expect(out()).toBe('notes.txt\nsubdir/\n');
  });

  it('reads files with cat', async () => {
    const { shell, out } = makeShell();
    await shell.runLine('cat notes.txt');
    expect(out()).toBe('alpha\nbeta\ngamma\n');
  });

  it('assigns and expands variables; unquoted ones split, quoted ones do not', async () => {
    const { shell, out } = makeShell();
    await shell.runLine('T="a  b"');
    await shell.runLine('echo $T');
    expect(out()).toBe('a b\n'); // split on whitespace, rejoined by echo
    await shell.runLine('echo "$T"');
    expect(out()).toBe('a b\na  b\n'); // quoted: the double space survives
  });

  it('drops an unquoted variable that expands to nothing', async () => {
    const { shell, out } = makeShell();
    await shell.runLine('echo $UNSET');
    expect(out()).toBe('\n'); // the word vanished; echo prints just its newline
    await shell.runLine('echo [$UNSET]');
    expect(out()).toContain('[]\n'); // literal brackets keep the word alive
  });

  it('supports set for reading and writing variables', async () => {
    const { shell, out, err } = makeShell();
    await shell.runLine('set X=hello');
    await shell.runLine('echo $X');
    expect(out()).toBe('hello\n');
    await shell.runLine('set Y');
    expect(err()).toContain('Y is not set');
  });

  it('short-circuits && and ||', async () => {
    const { shell, out } = makeShell();
    await shell.runLine('echo first && echo second');
    expect(out()).toBe('first\nsecond\n');
    await shell.runLine('nosuchcmd || echo fallback');
    expect(out()).toContain('fallback\n');
    await shell.runLine('echo ok && nosuchcmd && echo never');
    expect(out()).toContain('ok\n');
    expect(out()).not.toContain('never');
  });

  it('runs pipelines, feeding stdout to the next stdin', async () => {
    const { shell, out } = makeShell();
    await shell.runLine('cat notes.txt | grep alpha');
    expect(out()).toBe('alpha\n');
    await shell.runLine('echo hi | cat');
    expect(out()).toContain('hi\n');
  });

  it('grep over files prefixes matches with the file name', async () => {
    const { shell, out } = makeShell();
    await shell.runLine('grep am notes.txt');
    expect(out()).toBe('notes.txt:gamma\n');
  });

  it('grep without a match fails the && chain', async () => {
    const { shell, out } = makeShell();
    await shell.runLine('grep zzz notes.txt && echo yes');
    expect(out()).toBe('');
  });

  it('writes and appends with redirects', async () => {
    const { shell, kernel } = makeShell();
    await shell.runLine('echo hello > /tmp/out.txt');
    expect(kernel.files.get('/tmp/out.txt')).toBe('hello\n');
    await shell.runLine('echo more >> /tmp/out.txt');
    expect(kernel.files.get('/tmp/out.txt')).toBe('hello\nmore\n');
  });

  it('expands redirect targets', async () => {
    const { shell, kernel } = makeShell();
    await shell.runLine('OUT=/tmp/var.txt; echo hi > $OUT');
    expect(kernel.files.get('/tmp/var.txt')).toBe('hi\n');
  });

  it('surfaces redirect failures without dying', async () => {
    const { shell, err } = makeShell();
    await shell.runLine('echo hi > /nope/out.txt');
    expect(err()).toContain('/nope');
  });

  it('creates, moves and removes entries', async () => {
    const { shell, kernel } = makeShell();
    await shell.runLine('mkdir -p deep/dir');
    expect(kernel.dirs.has('/home/user/deep/dir')).toBe(true);
    await shell.runLine('touch new.txt');
    expect(kernel.files.has('/home/user/new.txt')).toBe(true);
    await shell.runLine('mv new.txt moved.txt');
    expect(kernel.files.has('/home/user/moved.txt')).toBe(true);
    expect(kernel.files.has('/home/user/new.txt')).toBe(false);
    await shell.runLine('cp notes.txt copy.txt');
    expect(kernel.files.get('/home/user/copy.txt')).toBe('alpha\nbeta\ngamma\n');
    await shell.runLine('rm moved.txt');
    expect(kernel.files.has('/home/user/moved.txt')).toBe(false);
  });

  it('refuses to remove a non-empty directory without -r', async () => {
    const { shell, err, kernel } = makeShell();
    await shell.runLine('rm subdir');
    expect(err()).toContain('not empty');
    expect(kernel.dirs.has('/home/user/subdir')).toBe(true);
    await shell.runLine('rm -r subdir');
    expect(kernel.dirs.has('/home/user/subdir')).toBe(false);
  });

  it('spins a process and kills it by pid', async () => {
    const { shell, kernel, out } = makeShell();
    await shell.runLine('spin');
    expect(out()).toContain('spin started');
    expect(kernel.spawned).toEqual(['spin']);
    await shell.runLine('kill -9 41');
    expect(kernel.killed).toEqual([{ pid: 41, signal: 'SIGKILL' }]);
  });

  it('lists processes', async () => {
    const { shell, out } = makeShell();
    await shell.runLine('ps');
    expect(out()).toContain('Nova');
    expect(out()).toContain('running');
  });

  it('reports command-not-found and syntax errors on stderr, then stays usable', async () => {
    const { shell, out, err } = makeShell();
    await shell.runLine('frobnicate');
    expect(err()).toContain('command not found');
    await shell.runLine('echo "unterminated');
    expect(err()).toContain('unterminated double quote');
    await shell.runLine('echo still here');
    expect(out()).toBe('still here\n');
  });

  it('clears the screen with a form feed', async () => {
    const { shell, out } = makeShell();
    await shell.runLine('clear');
    expect(out()).toBe('\f');
  });

  it('remembers and lists history', async () => {
    const { shell, kernel, out } = makeShell();
    await shell.runLine('echo one');
    await shell.runLine('echo two');
    expect(kernel.remembered).toEqual(['echo one', 'echo two']);
    await shell.runLine('history');
    expect(out()).toContain('echo one');
    expect(out()).toContain('echo two');
  });

  it('ignores blank lines without remembering them', async () => {
    const { shell, kernel } = makeShell();
    await shell.runLine('   ');
    expect(kernel.remembered).toHaveLength(0);
  });

  it('exit asks the host to quit', async () => {
    const { shell, kernel } = makeShell();
    await shell.runLine('exit');
    expect(kernel.exits).toBe(1);
  });

  it('help lists the built-ins', async () => {
    const { shell, out } = makeShell();
    await shell.runLine('help');
    expect(out()).toContain('pwd');
    expect(out()).toContain('kill');
  });

  it('&& short-circuits when the left side fails', async () => {
    const { shell, out, err, kernel } = makeShell();
    // mkdir into a nonexistent parent is ENOENT (the VFS does not create
    // parents implicitly), so the && chain must not run the second command.
    await shell.runLine('mkdir missing/deep && echo ran');
    expect(out()).toBe('');
    expect(err()).toContain('mkdir: parent "/home/user/missing" does not exist');
    expect(kernel.dirs.has('/home/user/missing/deep')).toBe(false);
  });

  it('exposes the built-in command names', () => {
    const { shell } = makeShell();
    expect(shell.commands).toContain('echo');
    expect(shell.commands).toContain('history');
    expect(shell.commands).toContain('exit');
  });

  it('seeds history without remembering the seeded lines', async () => {
    const { shell, kernel, out } = makeShell();
    shell.seedHistory(['  echo one  ', '', '   ', 'echo two']);
    expect(kernel.remembered).toHaveLength(0);
    await shell.runLine('history');
    expect(out()).toContain('echo one');
    expect(out()).toContain('echo two');
  });
});
