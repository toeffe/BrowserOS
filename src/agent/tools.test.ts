// Tool table tests (plan §4.2 risk rules, §4.3 safety). A small in-memory
// filesystem stands in for the VFS service — the service itself has its own
// tests; here we only need its syscall contract (ENOENT shapes, append merges,
// mkdir -p) to verify how tools.ts resolves names, gates confirmations, and
// updates the turn state.

import { describe, expect, it } from 'vitest';
import { SyscallError } from '../kernel/errors';
import { dirname, normalizePath } from '../fs/paths';
import { runTool } from './tools';
import type { ToolContext, ToolGateway, TurnState } from './tools';
import type { ConfirmRequest } from './confirm';

type Handler = (params: Record<string, unknown>) => unknown;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Minimal VFS stand-in: files, dirs, and the syscall shapes tools.ts expects. */
class FakeFs {
  readonly dirs = new Set<string>(['/', '/home', '/home/user']);
  readonly files = new Map<string, string>();

  constructor(files: Record<string, string>) {
    for (const [raw, content] of Object.entries(files)) {
      const path = normalizePath(raw);
      this.files.set(path, content);
      let parent = dirname(path);
      while (!this.dirs.has(parent) && parent !== parent.replace(/[^/]+$/, '')) {
        this.dirs.add(parent);
        parent = dirname(parent);
      }
    }
  }

  private requireDir(path: string): void {
    if (!this.dirs.has(path)) throw new SyscallError('ENOENT', `"${path}" not found`);
  }

  private requireFile(path: string): string {
    const content = this.files.get(path);
    if (content === undefined) throw new SyscallError('ENOENT', `"${path}" not found`);
    return content;
  }

  private requireParentDir(path: string): void {
    const parent = dirname(path);
    if (!this.dirs.has(parent)) throw new SyscallError('ENOENT', `parent of "${path}" missing`);
  }

  handlers(): Record<string, Handler> {
    return {
      'fs.stat': (params) => {
        const path = String(params.path);
        if (this.dirs.has(path)) return { type: 'dir', size: 0, mtime: 0, mode: '755', owner: 'user' };
        const content = this.files.get(path);
        if (content === undefined) throw new SyscallError('ENOENT', `"${path}" not found`);
        return { type: 'file', size: content.length, mtime: 0, mode: '644', owner: 'user' };
      },
      'fs.readdir': (params) => {
        const path = String(params.path);
        this.requireDir(path);
        const prefix = path === '/' ? '/' : `${path}/`;
        const entries: Array<{ name: string; type: 'file' | 'dir'; size: number; mtime: number }> = [];
        for (const dir of this.dirs) {
          if (dir === path) continue;
          if (dir.startsWith(prefix) && !dir.slice(prefix.length).includes('/')) {
            entries.push({ name: dir.slice(prefix.length), type: 'dir', size: 0, mtime: 0 });
          }
        }
        for (const [file, content] of this.files) {
          if (!file.startsWith(prefix) || file.slice(prefix.length).includes('/')) continue;
          entries.push({ name: file.slice(prefix.length), type: 'file', size: content.length, mtime: 0 });
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        return { entries };
      },
      'fs.read': (params) => {
        const path = String(params.path);
        const content = this.requireFile(path);
        return { data: textEncoder.encode(content), meta: { type: 'file', size: content.length, mtime: 0, mode: '644', owner: 'user' } };
      },
      'fs.write': (params) => {
        const path = String(params.path);
        if (!(params.data instanceof Uint8Array)) throw new SyscallError('EINVAL', 'data must be bytes');
        this.requireParentDir(path);
        if (this.dirs.has(path)) throw new SyscallError('EISDIR', `"${path}" is a directory`);
        this.files.set(path, textDecoder.decode(params.data));
        return { ok: true };
      },
      'fs.append': (params) => {
        const path = String(params.path);
        if (!(params.data instanceof Uint8Array)) throw new SyscallError('EINVAL', 'data must be bytes');
        this.requireParentDir(path);
        if (this.dirs.has(path)) throw new SyscallError('EISDIR', `"${path}" is a directory`);
        this.files.set(path, (this.files.get(path) ?? '') + textDecoder.decode(params.data));
        return { ok: true };
      },
      'fs.mkdir': (params) => {
        const path = String(params.path);
        if (this.dirs.has(path)) {
          if (params.recursive === true) return { ok: true };
          throw new SyscallError('EEXIST', `"${path}" already exists`);
        }
        if (this.files.has(path)) throw new SyscallError('EEXIST', `"${path}" already exists`);
        let current = '';
        for (const part of path.split('/')) {
          if (part === '') continue;
          current = `${current}/${part}`;
          this.dirs.add(normalizePath(current));
        }
        return { ok: true };
      },
      'fs.trash': (params) => {
        const path = String(params.path);
        if (!this.files.has(path) && !this.dirs.has(path)) throw new SyscallError('ENOENT', `"${path}" not found`);
        this.files.delete(path);
        this.dirs.delete(path);
        return { path: `/.trash/${path.slice(path.lastIndexOf('/') + 1)}` };
      },
      'fs.rename': (params) => {
        const from = String(params.from);
        const to = String(params.to);
        const content = this.requireFile(from);
        if (this.dirs.has(to)) throw new SyscallError('EEXIST', `"${to}" already exists`);
        this.requireParentDir(to);
        this.files.set(to, content);
        this.files.delete(from);
        return { ok: true };
      },
      'fs.copy': (params) => {
        const from = String(params.from);
        const to = String(params.to);
        const content = this.requireFile(from);
        this.requireParentDir(to);
        this.files.set(to, content);
        return { bytes: content.length };
      },
    };
  }
}

interface WindowSeed {
  pid: number;
  appId: string;
  title: string;
}

interface ProcessSeed {
  pid: number;
  name: string;
  state?: string;
}

interface ContextOptions {
  files?: Record<string, string>;
  apps?: string[];
  windows?: WindowSeed[];
  processes?: ProcessSeed[];
  /** What the confirm gate answers; defaults to true (approve). */
  confirmResult?: boolean;
  editorDirty?: (path: string) => boolean;
  pid?: number;
}

interface ContextHarness {
  ctx: ToolContext;
  state: TurnState;
  confirms: ConfirmRequest[];
  calls: Array<{ method: string; params: Record<string, unknown> }>;
  posts: Array<{ kind: string; payload: unknown }>;
  fs: FakeFs;
}

function makeContext(options: ContextOptions = {}): ContextHarness {
  const fs = new FakeFs(options.files ?? {});
  const confirms: ConfirmRequest[] = [];
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const posts: Array<{ kind: string; payload: unknown }> = [];
  const pid = options.pid ?? 7;

  const handlers: Record<string, Handler> = {
    ...fs.handlers(),
    'ui.apps': () => ({ apps: options.apps ?? [] }),
    'ui.open': () => ({ pid: 99 }),
    'ui.window': () => ({ ok: true }),
    'ui.windows': () => ({ windows: options.windows ?? [] }),
    'proc.ps': () => ({
      processes: (options.processes ?? []).map((p) => ({
        pid: p.pid,
        name: p.name,
        owner: 'user',
        state: p.state ?? 'running',
        startedAt: 0,
        permissions: [],
      })),
    }),
    'proc.kill': () => ({ ok: true }),
    'ui.appearance': (params) => ({
      theme: typeof params.theme === 'string' ? params.theme : 'system',
      wallpaper: typeof params.wallpaper === 'string' ? params.wallpaper : 'grid',
    }),
    'ai.hush': () => ({ ok: true }),
  };

  const gateway: ToolGateway = {
    call: async (method, params) => {
      calls.push({ method, params });
      const handler = handlers[method];
      if (handler === undefined) throw new SyscallError('ENOSYS', `no handler for ${method}`);
      return handler(params);
    },
    post: (message) => {
      posts.push(message as { kind: string; payload: unknown });
    },
    pid: () => pid,
  };

  const state: TurnState = { lastFile: null, sawRead: false };
  const ctx: ToolContext = {
    gateway,
    confirm: async (request) => {
      confirms.push(request);
      return options.confirmResult ?? true;
    },
    state,
    ...(options.editorDirty !== undefined ? { editorDirty: options.editorDirty } : {}),
  };
  return { ctx, state, confirms, calls, posts, fs };
}

function callsTo(calls: Array<{ method: string }>, method: string): number {
  return calls.filter((call) => call.method === method).length;
}

const NOTES: Record<string, string> = {
  '/home/user/notes.txt': 'buy milk',
  '/home/user/list.txt': 'eggs',
  '/home/user/projects/idea.txt': 'a better mousetrap',
  '/home/user/pictures/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
};

// ------------------------------------------------------------------ basics

describe('runTool basics', () => {
  it('calculates with the calculator evaluator', async () => {
    const { ctx } = makeContext();
    const result = await runTool({ tool: 'calculate', expr: '17*23' }, ctx);
    expect(result.say).toContain('391');
    expect(result.declined).toBeUndefined();
  });

  it('reports a bad expression without executing anything', async () => {
    const { ctx } = makeContext();
    const result = await runTool({ tool: 'calculate', expr: '1+' }, ctx);
    expect(result.declined).toBe(true);
    expect(result.say).toContain("couldn't work that out");
  });

  it('lists installed apps', async () => {
    const { ctx } = makeContext({ apps: ['calculator', 'editor', 'files'] });
    const result = await runTool({ tool: 'list_apps' }, ctx);
    expect(result.say).toContain('calculator');
    expect(result.say).toContain('files');
  });

  it('hushes speech and never confirms (a safety stop)', async () => {
    const { ctx, confirms, calls } = makeContext({ apps: [] });
    ctx.state.sawRead = true; // even after a read, hush must not be gated
    const result = await runTool({ tool: 'hush' }, ctx);
    expect(callsTo(calls, 'ai.hush')).toBe(1);
    expect(confirms).toHaveLength(0);
    expect(result.say.toLowerCase()).toContain('quiet');
  });
});

// ------------------------------------------------------------ open_anything

describe('open_anything', () => {
  it('opens a live app by alias', async () => {
    const { ctx, calls } = makeContext({ apps: ['calculator', 'editor'] });
    const result = await runTool({ tool: 'open_anything', target: 'calc' }, ctx);
    expect(result.declined).toBeUndefined();
    expect(calls).toContainEqual({ method: 'ui.open', params: { appId: 'calculator' } });
  });

  it('opens a multi-word app alias', async () => {
    const { ctx, calls } = makeContext({ apps: ['editor'] });
    const result = await runTool({ tool: 'open_anything', target: 'notes editor' }, ctx);
    expect(result.declined).toBeUndefined();
    expect(calls).toContainEqual({ method: 'ui.open', params: { appId: 'editor' } });
  });

  it('refuses an app that is not installed', async () => {
    const { ctx, calls } = makeContext({ apps: ['editor'] });
    const result = await runTool({ tool: 'open_anything', target: 'calculator' }, ctx);
    expect(result.declined).toBe(true);
    expect(callsTo(calls, 'ui.open')).toBe(0);
  });

  it('opens a text file in the editor and records it as lastFile', async () => {
    const { ctx, state, calls } = makeContext({ files: NOTES, apps: ['editor'] });
    const result = await runTool({ tool: 'open_anything', target: 'notes.txt' }, ctx);
    expect(result.declined).toBeUndefined();
    expect(calls).toContainEqual({ method: 'ui.open', params: { appId: 'editor', args: { path: '/home/user/notes.txt' } } });
    expect(state.lastFile).toBe('/home/user/notes.txt');
  });

  it('opens an SVG in the image viewer', async () => {
    const { ctx, calls } = makeContext({ files: NOTES, apps: ['imageviewer'] });
    await runTool({ tool: 'open_anything', target: 'logo.svg' }, ctx);
    expect(calls).toContainEqual({
      method: 'ui.open',
      params: { appId: 'imageviewer', args: { path: '/home/user/pictures/logo.svg' } },
    });
  });

  it('"open that note" resolves through the name search to the last-created note', async () => {
    const { ctx, state, calls } = makeContext({ files: NOTES, apps: ['editor'] });
    // The realistic flow: "create a note saying buy milk" left lastFile at
    // notes.txt; "open that note" finds notes.txt by name again.
    state.lastFile = '/home/user/notes.txt';
    const result = await runTool({ tool: 'open_anything', target: 'that note' }, ctx);
    expect(result.declined).toBeUndefined();
    expect(calls).toContainEqual({ method: 'ui.open', params: { appId: 'editor', args: { path: '/home/user/notes.txt' } } });
  });

  it('"that <thing>" with no name match falls back to lastFile', async () => {
    const { ctx, state, calls } = makeContext({ files: NOTES, apps: ['editor'] });
    state.lastFile = '/home/user/projects/idea.txt';
    const result = await runTool({ tool: 'open_anything', target: 'that thing' }, ctx);
    expect(result.declined).toBeUndefined();
    expect(calls).toContainEqual({
      method: 'ui.open',
      params: { appId: 'editor', args: { path: '/home/user/projects/idea.txt' } },
    });
  });

  it('says so when nothing matches', async () => {
    const { ctx } = makeContext({ files: NOTES, apps: [] });
    const result = await runTool({ tool: 'open_anything', target: 'zzz' }, ctx);
    expect(result.declined).toBe(true);
    expect(result.say).toContain("couldn't find");
  });
});

// ------------------------------------------------------------------ window

describe('window tool', () => {
  const windows: WindowSeed[] = [
    { pid: 3, appId: 'files', title: 'Files' },
    { pid: 4, appId: 'terminal', title: 'Terminal' },
  ];

  it('focuses a window without confirming', async () => {
    const { ctx, confirms, calls } = makeContext({ windows });
    const result = await runTool({ tool: 'window', target: 'files', action: 'focus' }, ctx);
    expect(confirms).toHaveLength(0);
    expect(calls).toContainEqual({ method: 'ui.window', params: { pid: 3, action: 'focus' } });
    expect(result.say).toContain('Files');
  });

  it('snaps a window to the left', async () => {
    const { ctx, calls } = makeContext({ windows });
    await runTool({ tool: 'window', target: 'files', action: 'snapLeft' }, ctx);
    expect(calls).toContainEqual({ method: 'ui.window', params: { pid: 3, action: 'snapLeft' } });
  });

  it('confirms before closing, and does nothing when declined', async () => {
    const { ctx, confirms } = makeContext({ windows, confirmResult: false });
    const result = await runTool({ tool: 'window', target: 'terminal', action: 'close' }, ctx);
    expect(confirms).toHaveLength(1);
    expect(confirms[0]?.action).toBe('Close Terminal');
    expect(result.declined).toBe(true);
  });

  it('closes after approval', async () => {
    const { ctx, calls } = makeContext({ windows });
    await runTool({ tool: 'window', target: 'terminal', action: 'close' }, ctx);
    expect(calls).toContainEqual({ method: 'ui.window', params: { pid: 4, action: 'close' } });
  });

  it('reports an unknown window', async () => {
    const { ctx, calls } = makeContext({ windows });
    const result = await runTool({ tool: 'window', target: 'zzz', action: 'focus' }, ctx);
    expect(result.declined).toBe(true);
    expect(callsTo(calls, 'ui.window')).toBe(0);
  });
});

// --------------------------------------------------------------- file reads

describe('file reads', () => {
  it('lists the home directory by default', async () => {
    const { ctx } = makeContext({ files: NOTES });
    const result = await runTool({ tool: 'list_files' }, ctx);
    expect(result.say).toContain('In /home/user');
    expect(result.say).toContain('notes.txt');
    expect(result.say).toContain('projects/');
  });

  it('lists a named folder', async () => {
    const { ctx, calls } = makeContext({ files: NOTES });
    const result = await runTool({ tool: 'list_files', path: 'projects' }, ctx);
    expect(calls).toContainEqual({ method: 'fs.readdir', params: { path: '/home/user/projects' } });
    expect(result.say).toContain('idea.txt');
  });

  it('refuses to list a file', async () => {
    const { ctx } = makeContext({ files: NOTES });
    const result = await runTool({ tool: 'list_files', path: 'notes.txt' }, ctx);
    expect(result.declined).toBe(true);
    expect(result.say).toContain('not a folder');
  });

  it('reads a file, sets lastFile and sawRead', async () => {
    const { ctx, state } = makeContext({ files: NOTES });
    const result = await runTool({ tool: 'read_file', target: 'notes.txt' }, ctx);
    expect(result.say).toBe('buy milk');
    expect(state.lastFile).toBe('/home/user/notes.txt');
    expect(state.sawRead).toBe(true);
  });

  it('truncates a long read', async () => {
    const long = 'x'.repeat(2500);
    const { ctx } = makeContext({ files: { '/home/user/big.txt': long } });
    const result = await runTool({ tool: 'read_file', target: 'big.txt' }, ctx);
    expect(result.say.length).toBeLessThanOrEqual(2100);
    expect(result.say).toContain('truncated');
  });

  it('finds files by name, nested included', async () => {
    const { ctx } = makeContext({ files: NOTES });
    const result = await runTool({ tool: 'find_file', name: 'idea' }, ctx);
    expect(result.say).toContain('/home/user/projects/idea.txt');
  });

  it('reports when nothing is found', async () => {
    const { ctx } = makeContext({ files: NOTES });
    const result = await runTool({ tool: 'find_file', name: 'zzz' }, ctx);
    expect(result.declined).toBe(true);
  });
});

// -------------------------------------------------------------- sawRead rule

describe('sawRead escalation (plan §4.3)', () => {
  it('confirms a normally-safe action after a read in the same turn', async () => {
    const { ctx, confirms, calls } = makeContext({ files: NOTES, apps: ['calculator'] });
    ctx.state.sawRead = true;
    const result = await runTool({ tool: 'open_anything', target: 'calculator' }, ctx);
    expect(confirms).toHaveLength(1);
    expect(result.declined).toBeUndefined();
    expect(callsTo(calls, 'ui.open')).toBe(1);
  });

  it('declines the follow-up action when the user says no', async () => {
    const { ctx, calls } = makeContext({ files: NOTES, apps: ['calculator'], confirmResult: false });
    ctx.state.sawRead = true;
    const result = await runTool({ tool: 'open_anything', target: 'calculator' }, ctx);
    expect(result.declined).toBe(true);
    expect(callsTo(calls, 'ui.open')).toBe(0);
  });

  it('does not gate read-only tools', async () => {
    const { ctx, confirms } = makeContext({ files: NOTES });
    ctx.state.sawRead = true;
    await runTool({ tool: 'list_files' }, ctx);
    await runTool({ tool: 'find_file', name: 'notes' }, ctx);
    expect(confirms).toHaveLength(0);
  });
});

// ----------------------------------------------------------- file writes

describe('file writes', () => {
  it('creates a new file without confirming (safe: new path only)', async () => {
    const { ctx, state, confirms, calls } = makeContext({ files: NOTES });
    const result = await runTool({ tool: 'create_file', name: 'shopping', content: 'buy milk' }, ctx);
    expect(confirms).toHaveLength(0);
    expect(result.declined).toBeUndefined();
    const write = calls.find((call) => call.method === 'fs.write');
    expect(write?.params.path).toBe('/home/user/shopping.txt');
    expect(textDecoder.decode(write?.params.data as Uint8Array)).toBe('buy milk');
    expect(state.lastFile).toBe('/home/user/shopping.txt');
  });

  it('confirms before replacing an existing file', async () => {
    const { ctx, confirms, fs } = makeContext({ files: NOTES });
    const result = await runTool({ tool: 'create_file', name: 'notes.txt', content: 'new content' }, ctx);
    expect(confirms).toHaveLength(1);
    expect(confirms[0]?.action).toContain('/home/user/notes.txt');
    expect(result.declined).toBeUndefined();
    expect(fs.files.get('/home/user/notes.txt')).toBe('new content');
  });

  it('does not write when the replacement is declined', async () => {
    const { ctx, fs } = makeContext({ files: NOTES, confirmResult: false });
    const result = await runTool({ tool: 'overwrite_file', target: 'notes.txt', content: 'gone' }, ctx);
    expect(result.declined).toBe(true);
    expect(result.say).toContain("didn't overwrite");
    expect(fs.files.get('/home/user/notes.txt')).toBe('buy milk');
  });

  it('overwrite_file on a missing file creates it without confirming', async () => {
    const { ctx, confirms, fs } = makeContext({ files: NOTES });
    const result = await runTool({ tool: 'overwrite_file', target: 'fresh', content: 'hi' }, ctx);
    expect(confirms).toHaveLength(0);
    expect(result.say).toContain('Created');
    expect(fs.files.get('/home/user/fresh.txt')).toBe('hi');
  });

  it('warns before writing into a file with unsaved editor changes', async () => {
    const { ctx, confirms } = makeContext({
      files: NOTES,
      editorDirty: (path) => path === '/home/user/notes.txt',
    });
    await runTool({ tool: 'append_file', target: 'notes.txt', content: ' more' }, ctx);
    expect(confirms).toHaveLength(1);
    expect(confirms[0]?.warning).toContain('unsaved changes');
  });

  it('appends to an existing file without confirming (nothing is replaced)', async () => {
    const { ctx, fs, confirms } = makeContext({ files: NOTES });
    const result = await runTool({ tool: 'append_file', target: 'notes.txt', content: ' and bread' }, ctx);
    expect(result.declined).toBeUndefined();
    expect(confirms).toHaveLength(0);
    expect(fs.files.get('/home/user/notes.txt')).toBe('buy milk and bread');
  });

  it('append to a missing file creates it', async () => {
    const { ctx, fs } = makeContext({ files: NOTES });
    const result = await runTool({ tool: 'append_file', target: 'later', content: 'note' }, ctx);
    expect(result.say).toContain("couldn't find");
    expect(fs.files.get('/home/user/later.txt')).toBe('note');
  });

  it('makes a directory, idempotently', async () => {
    const { ctx, fs } = makeContext({ files: NOTES });
    const created = await runTool({ tool: 'make_dir', name: 'projects', in: 'documents' }, ctx);
    expect(created.declined).toBeUndefined();
    expect(fs.dirs.has('/home/user/documents/projects')).toBe(true);
    const again = await runTool({ tool: 'make_dir', name: 'projects', in: 'documents' }, ctx);
    expect(again.say).toContain('already exists');
  });
});

// -------------------------------------------------------- move / copy / trash

describe('move, copy and trash', () => {
  it('always confirms a move, then renames', async () => {
    const { ctx, confirms, fs, state } = makeContext({ files: NOTES });
    state.lastFile = '/home/user/notes.txt';
    const result = await runTool({ tool: 'move', from: 'notes.txt', to: 'list.txt' }, ctx);
    expect(confirms).toHaveLength(1);
    expect(confirms[0]?.action).toContain('/home/user/notes.txt');
    expect(result.declined).toBeUndefined();
    expect(fs.files.has('/home/user/notes.txt')).toBe(false);
    expect(fs.files.get('/home/user/list.txt')).toBe('buy milk');
    expect(state.lastFile).toBe('/home/user/list.txt');
  });

  it('a move declined leaves the file untouched', async () => {
    const { ctx, fs } = makeContext({ files: NOTES, confirmResult: false });
    await runTool({ tool: 'move', from: 'notes.txt', to: 'list2.txt' }, ctx);
    expect(fs.files.get('/home/user/notes.txt')).toBe('buy milk');
    expect(fs.files.has('/home/user/list2.txt')).toBe(false);
  });

  it('a move into a folder lands inside it under the source name', async () => {
    const { ctx, fs } = makeContext({ files: NOTES });
    await runTool({ tool: 'move', from: 'notes.txt', to: 'projects' }, ctx);
    expect(fs.files.get('/home/user/projects/notes.txt')).toBe('buy milk');
  });

  it('copies onto a new path without confirming', async () => {
    const { ctx, confirms, fs } = makeContext({ files: NOTES });
    const result = await runTool({ tool: 'copy', from: 'notes.txt', to: 'backup.txt' }, ctx);
    expect(confirms).toHaveLength(0);
    expect(result.say).toContain('Copied');
    expect(fs.files.get('/home/user/backup.txt')).toBe('buy milk');
    expect(fs.files.get('/home/user/notes.txt')).toBe('buy milk');
  });

  it('confirms a copy that replaces an existing file', async () => {
    const { ctx, confirms } = makeContext({ files: NOTES });
    await runTool({ tool: 'copy', from: 'notes.txt', to: 'list.txt' }, ctx);
    expect(confirms).toHaveLength(1);
    expect(confirms[0]?.action).toContain('replacing');
  });

  it('trashes only after confirmation', async () => {
    const { ctx, confirms, fs, state } = makeContext({ files: NOTES });
    state.lastFile = '/home/user/notes.txt';
    const result = await runTool({ tool: 'trash', target: 'notes.txt' }, ctx);
    expect(confirms).toHaveLength(1);
    expect(confirms[0]?.action).toContain('/home/user/notes.txt');
    expect(result.declined).toBeUndefined();
    expect(fs.files.has('/home/user/notes.txt')).toBe(false);
    expect(state.lastFile).toBeNull();
  });

  it('trash declined keeps the file', async () => {
    const { ctx, fs } = makeContext({ files: NOTES, confirmResult: false });
    const result = await runTool({ tool: 'trash', target: 'notes.txt' }, ctx);
    expect(result.declined).toBe(true);
    expect(result.say).toContain("didn't delete");
    expect(fs.files.get('/home/user/notes.txt')).toBe('buy milk');
  });
});

// ------------------------------------------------------- appearance / procs

describe('appearance and processes', () => {
  it('sets the theme', async () => {
    const { ctx, calls } = makeContext();
    const result = await runTool({ tool: 'set_theme', theme: 'dark' }, ctx);
    expect(calls).toContainEqual({ method: 'ui.appearance', params: { theme: 'dark' } });
    expect(result.say).toContain('dark');
  });

  it('sets a known wallpaper', async () => {
    const { ctx, calls } = makeContext();
    const result = await runTool({ tool: 'set_wallpaper', name: 'dusk' }, ctx);
    expect(calls).toContainEqual({ method: 'ui.appearance', params: { wallpaper: 'dusk' } });
    expect(result.say).toContain('Dusk');
  });

  it('lists the known wallpapers when the name is unknown', async () => {
    const { ctx } = makeContext();
    const result = await runTool({ tool: 'set_wallpaper', name: 'hologram' }, ctx);
    expect(result.declined).toBe(true);
    expect(result.say).toContain('grid');
    expect(result.say).toContain('meadow');
  });

  it('lists running processes', async () => {
    const { ctx } = makeContext({ processes: [{ pid: 2, name: 'terminal' }, { pid: 3, name: 'Files' }] });
    const result = await runTool({ tool: 'processes' }, ctx);
    expect(result.say).toContain('terminal (pid 2)');
  });

  it('confirms a kill, then SIGTERMs', async () => {
    const { ctx, confirms, calls } = makeContext({ processes: [{ pid: 2, name: 'terminal' }] });
    const result = await runTool({ tool: 'kill_process', target: 'terminal' }, ctx);
    expect(confirms).toHaveLength(1);
    expect(confirms[0]?.action).toBe('Kill terminal (pid 2)');
    expect(result.declined).toBeUndefined();
    expect(calls).toContainEqual({ method: 'proc.kill', params: { pid: 2, signal: 'SIGTERM' } });
  });

  it('refuses to kill itself without confirming', async () => {
    const { ctx, confirms, calls } = makeContext({
      pid: 7,
      processes: [{ pid: 7, name: 'assistant' }],
    });
    const result = await runTool({ tool: 'kill_process', target: 'assistant' }, ctx);
    expect(confirms).toHaveLength(0);
    expect(result.say).toContain("can't close myself");
    expect(callsTo(calls, 'proc.kill')).toBe(0);
  });
});

// ---------------------------------------------------------------- tetris

describe('tetris tool', () => {
  it('starts a sprint: launches the window and posts the host command', async () => {
    const { ctx, calls, posts } = makeContext();
    const result = await runTool({ tool: 'tetris', command: 'start', mode: 'sprint' }, ctx);
    expect(calls).toContainEqual({ method: 'ui.open', params: { appId: 'tetris' } });
    expect(posts).toContainEqual({
      kind: 'app',
      payload: { type: 'agent-tetris', command: 'start', mode: 'sprint' },
    });
    expect(result.say).toContain('sprint');
  });

  it('defaults an unknown mode to marathon', async () => {
    const { ctx, posts } = makeContext();
    await runTool({ tool: 'tetris', command: 'start', mode: 'turbo' }, ctx);
    expect(posts[0]?.payload).toEqual({ type: 'agent-tetris', command: 'start', mode: 'marathon' });
  });

  it('pauses a running game without confirming', async () => {
    const { ctx, posts } = makeContext({ windows: [{ pid: 5, appId: 'tetris', title: 'VibeTrisimo' }] });
    const result = await runTool({ tool: 'tetris', command: 'pause' }, ctx);
    expect(posts).toContainEqual({ kind: 'app', payload: { type: 'agent-tetris', command: 'pause' } });
    expect(result.declined).toBeUndefined();
  });

  it('reports when the game is not open', async () => {
    const { ctx, posts } = makeContext();
    const result = await runTool({ tool: 'tetris', command: 'mute' }, ctx);
    expect(result.declined).toBe(true);
    expect(result.say).toContain('not open');
    expect(posts).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- errors

describe('error mapping', () => {
  it('turns a syscall failure into a friendly line', async () => {
    const { ctx } = makeContext({ files: NOTES });
    // Force a failure mid-run: reading a path that resolves but cannot be read.
    const result = await runTool({ tool: 'open_anything', target: 'notes.txt' }, ctx);
    expect(result.declined).toBeUndefined(); // sanity: the happy path works
    const broken: ToolContext = {
      ...ctx,
      gateway: {
        ...ctx.gateway,
        call: async (method, params) => {
          if (method === 'ui.open') throw new SyscallError('EPERM', 'no permission');
          return ctx.gateway.call(method, params);
        },
      },
    };
    const failed = await runTool({ tool: 'open_anything', target: 'notes.txt' }, broken);
    expect(failed.declined).toBe(true);
    expect(failed.say).toContain('permission');
  });
});
