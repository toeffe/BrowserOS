// Turn-engine tests (plan §4.1/§4.3): parser-first ordering, the strict
// JSON LLM fallback with one retry, the 5-step cap, Stop, per-turn sawRead
// reset, confirmation routing for model-originated actions, and the capped
// action log. The gateway is an in-memory stand-in for the VFS + UI syscalls;
// the LLM bridge is scripted.

import { describe, expect, it } from 'vitest';
import { createAgent, interpret, LOG_DIR, LOG_PATH, LOG_CAP_BYTES, MAX_STEPS } from './agent';
import type { Agent, AgentOptions, LlmBridge } from './agent';
import type { ConfirmGate, ConfirmRequest } from './confirm';
import type { ToolGateway } from './tools';
import { SyscallError } from '../kernel/errors';
import { dirname, normalizePath } from '../fs/paths';
import type { AiChatMessage } from '../kernel/syscalls';

const NOW = Date.UTC(2026, 0, 1);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

// ------------------------------------------------------------------- fakes

class FakeFs {
  readonly dirs = new Set<string>(['/', '/home', '/home/user']);
  readonly files = new Map<string, string>();

  constructor(files: Record<string, string>) {
    for (const [raw, content] of Object.entries(files)) {
      const path = normalizePath(raw);
      this.files.set(path, content);
      let parent = dirname(path);
      while (!this.dirs.has(parent)) {
        this.dirs.add(parent);
        parent = dirname(parent);
      }
    }
  }

  handlers(): Record<string, (params: Record<string, unknown>) => unknown> {
    return {
      'fs.stat': (params) => {
        const path = String(params.path);
        if (this.dirs.has(path)) return { type: 'dir', size: 0, mtime: 0, mode: '755', owner: 'user' };
        const content = this.files.get(path);
        if (content === undefined) throw new SyscallError('ENOENT', `not found: ${path}`);
        return { type: 'file', size: content.length, mtime: 0, mode: '644', owner: 'user' };
      },
      'fs.readdir': (params) => {
        const path = String(params.path);
        if (!this.dirs.has(path)) throw new SyscallError('ENOENT', `not found: ${path}`);
        const prefix = path === '/' ? '/' : `${path}/`;
        const entries: Array<{ name: string; type: 'file' | 'dir'; size: number; mtime: number }> = [];
        for (const [file, content] of this.files) {
          if (file.startsWith(prefix) && !file.slice(prefix.length).includes('/')) {
            entries.push({ name: file.slice(prefix.length), type: 'file', size: content.length, mtime: 0 });
          }
        }
        for (const dir of this.dirs) {
          if (dir !== path && dir.startsWith(prefix) && !dir.slice(prefix.length).includes('/')) {
            entries.push({ name: dir.slice(prefix.length), type: 'dir', size: 0, mtime: 0 });
          }
        }
        return { entries };
      },
      'fs.read': (params) => {
        const path = String(params.path);
        const content = this.files.get(path);
        if (content === undefined) throw new SyscallError('ENOENT', `not found: ${path}`);
        return { data: encoder.encode(content), meta: { type: 'file', size: content.length, mtime: 0, mode: '644', owner: 'user' } };
      },
      'fs.write': (params) => {
        const path = String(params.path);
        if (this.dirs.has(path)) throw new SyscallError('EISDIR', 'is a directory');
        if (!(params.data instanceof Uint8Array)) throw new SyscallError('EINVAL', 'bytes expected');
        this.files.set(path, decoder.decode(params.data));
        return { ok: true };
      },
      'fs.append': (params) => {
        const path = String(params.path);
        if (this.dirs.has(path)) throw new SyscallError('EISDIR', 'is a directory');
        if (!(params.data instanceof Uint8Array)) throw new SyscallError('EINVAL', 'bytes expected');
        this.files.set(path, (this.files.get(path) ?? '') + decoder.decode(params.data));
        return { ok: true };
      },
      'fs.mkdir': (params) => {
        const path = String(params.path);
        this.dirs.add(normalizePath(path));
        return { ok: true };
      },
      'fs.trash': (params) => {
        const path = String(params.path);
        if (!this.files.has(path)) throw new SyscallError('ENOENT', `not found: ${path}`);
        this.files.delete(path);
        return { path: '/.trash/x' };
      },
      'fs.rename': (params) => {
        const from = String(params.from);
        const to = String(params.to);
        const content = this.files.get(from);
        if (content === undefined) throw new SyscallError('ENOENT', `not found: ${from}`);
        this.files.set(to, content);
        this.files.delete(from);
        return { ok: true };
      },
      'fs.copy': (params) => {
        const from = String(params.from);
        const to = String(params.to);
        const content = this.files.get(from);
        if (content === undefined) throw new SyscallError('ENOENT', `not found: ${from}`);
        this.files.set(to, content);
        return { bytes: content.length };
      },
      'ui.apps': () => ({ apps: ['calculator', 'editor', 'files', 'tetris'] }),
      'ui.open': () => ({ pid: 99 }),
      'ui.window': () => ({ ok: true }),
      'ui.windows': () => ({ windows: [] }),
      'ui.appearance': () => ({ ok: true }),
      'proc.ps': () => ({ processes: [] }),
      'proc.kill': () => ({ ok: true }),
      'ai.hush': () => ({ ok: true }),
    };
  }
}

interface HarnessOptions {
  files?: Record<string, string>;
  /** Scripted LLM responses, in order. Omit for a loaded-but-unused bridge. */
  script?: string[];
  llm?: boolean;
  confirmResults?: boolean[];
  history?: AiChatMessage[];
  genParams?: Record<string, unknown>;
}

interface Harness {
  options: AgentOptions;
  fs: FakeFs;
  asks: ConfirmRequest[];
  llmCalls: Array<{ messages: AiChatMessage[]; params?: Record<string, unknown> | undefined }>;
  actions: string[];
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const fs = new FakeFs(options.files ?? {});
  const handlers = fs.handlers();
  const asks: ConfirmRequest[] = [];
  let confirmIndex = 0;
  const confirmResults = options.confirmResults;

  const gateway: ToolGateway = {
    call: async (method, params) => {
      const handler = handlers[method];
      if (handler === undefined) throw new SyscallError('ENOSYS', `no handler for ${method}`);
      return handler(params);
    },
    post: () => {},
    pid: () => 7,
  };

  const confirm: ConfirmGate = {
    ask: async (request) => {
      asks.push(request);
      if (confirmResults === undefined) return true;
      const result = confirmResults[confirmIndex] ?? confirmResults[confirmResults.length - 1] ?? true;
      confirmIndex += 1;
      return result;
    },
    approve: () => {},
    reject: () => {},
    cancelAll: () => {},
    pending: () => false,
  };

  const llmCalls: Harness['llmCalls'] = [];
  const bridge: LlmBridge = {
    loaded: () => options.llm !== false,
    generate: async (messages, params) => {
      llmCalls.push({ messages, params });
      const script = options.script;
      if (script === undefined) throw new Error('scripted LLM called unexpectedly');
      const next = script[llmCalls.length - 1];
      if (next === undefined) throw new Error('unexpected extra generate call');
      return next;
    },
    cancel: () => {},
  };

  const actions: string[] = [];
  const agentOptions: AgentOptions = {
    gateway,
    confirm,
    llm: bridge,
    now: () => NOW,
    onAction: (line) => {
      actions.push(line);
    },
    ...(options.history !== undefined ? { history: () => options.history ?? [] } : {}),
    ...(options.genParams !== undefined ? { genParams: options.genParams } : {}),
  };
  return { options: agentOptions, fs, asks, llmCalls, actions };
}

function json(tool: string, args: Record<string, unknown>, say?: string): string {
  return JSON.stringify({ tool, args, ...(say !== undefined ? { say } : {}) });
}

// ------------------------------------------------------- interpret (strict)

describe('interpret', () => {
  it('parses a clean tool object', () => {
    expect(interpret(json('open_anything', { target: 'calculator' }))).toEqual({
      kind: 'tool',
      intent: { tool: 'open_anything', target: 'calculator' },
    });
  });

  it('parses a fenced object', () => {
    const raw = '```json\n' + json('reply', {}, 'Hi.') + '\n```';
    expect(interpret(raw)).toEqual({ kind: 'reply', say: 'Hi.' });
  });

  it('tolerates junk after the object (small models append fragments)', () => {
    const raw = json('open_anything', { target: 'files' }) + ', "say": "Opening files..."';
    expect(interpret(raw)).toEqual({
      kind: 'tool',
      intent: { tool: 'open_anything', target: 'files' },
    });
    expect(interpret(json('set_theme', { theme: 'light' }) + '.')).toEqual({
      kind: 'tool',
      intent: { tool: 'set_theme', theme: 'light' },
    });
  });

  it('keeps braces inside strings out of the balance scan', () => {
    const raw = json('create_file', { name: 'a{b}.txt', content: 'x } y' });
    expect(interpret(raw)).toEqual({
      kind: 'tool',
      intent: { tool: 'create_file', name: 'a{b}.txt', content: 'x } y' },
    });
  });

  it('rejects text with no balanced object', () => {
    expect(interpret('not json at all')).toBeNull();
    expect(interpret('{"tool": "open_anything"')).toBeNull();
    expect(interpret('')).toBeNull();
  });

  it('rejects unknown tools and bad arg shapes even inside balanced JSON', () => {
    expect(interpret(json('launch_missiles', {}))).toBeNull();
    expect(interpret(json('window', { target: 'files', action: 'explode' }))).toBeNull();
    expect(interpret(json('read_file', {}))).toBeNull();
  });

  it('requires a say for replies', () => {
    expect(interpret(json('reply', {}))).toBeNull();
  });

  it('rejects a reply with a non-string say', () => {
    expect(interpret('{"tool": "reply", "args": {}, "say": 42}')).toBeNull();
  });

  it('rejects JSON that is not an object', () => {
    expect(interpret('42')).toBeNull();
    expect(interpret('null')).toBeNull();
    expect(interpret('"just a string"')).toBeNull();
  });

  it('rejects a missing or non-string tool name', () => {
    expect(interpret('{"args": {}}')).toBeNull();
    expect(interpret('{"tool": 42, "args": {}}')).toBeNull();
  });

  it('treats non-object args as empty', () => {
    expect(interpret('{"tool": "list_apps", "args": "junk"}')).toEqual({
      kind: 'tool',
      intent: { tool: 'list_apps' },
    });
    expect(interpret('{"tool": "list_apps", "args": [1, 2]}')).toEqual({
      kind: 'tool',
      intent: { tool: 'list_apps' },
    });
  });

  it('treats blank string args as missing', () => {
    expect(interpret(json('open_anything', { target: '   ' }))).toBeNull();
  });

  it('tracks escapes inside strings when extracting the object', () => {
    // JSON.parse fails on the trailing junk, so the balance scan runs; the
    // escaped quotes inside the say string must not end the string early.
    const raw = '{"tool": "reply", "args": {}, "say": "he said \\"hi\\" loudly"} trailing junk';
    expect(interpret(raw)).toEqual({ kind: 'reply', say: 'he said "hi" loudly' });
  });

  it('rejects a stray backslash outside a string', () => {
    // The scan survives the backslash, but the extracted text is not JSON.
    expect(interpret('{"tool": "reply", \\ "args": {}, "say": "x"}')).toBeNull();
  });
});

// ------------------------------------------------- actionToIntent the matrix

describe('actionToIntent validation matrix', () => {
  const valid: Array<[string, Record<string, unknown>, unknown]> = [
    ['open_anything', { target: 'calculator' }, { tool: 'open_anything', target: 'calculator' }],
    ['list_apps', {}, { tool: 'list_apps' }],
    ['window', { target: 'files', action: 'focus' }, { tool: 'window', target: 'files', action: 'focus' }],
    ['list_files', { path: 'projects' }, { tool: 'list_files', path: 'projects' }],
    ['list_files', {}, { tool: 'list_files' }],
    ['read_file', { target: 'notes.txt' }, { tool: 'read_file', target: 'notes.txt' }],
    ['find_file', { name: 'idea', in: 'documents' }, { tool: 'find_file', name: 'idea', in: 'documents' }],
    ['find_file', { name: 'idea' }, { tool: 'find_file', name: 'idea' }],
    ['make_dir', { name: 'projects', in: 'documents' }, { tool: 'make_dir', name: 'projects', in: 'documents' }],
    ['make_dir', { name: 'projects' }, { tool: 'make_dir', name: 'projects' }],
    ['create_file', { name: 'a', content: 'b' }, { tool: 'create_file', name: 'a', content: 'b' }],
    ['create_file', { name: 'a' }, { tool: 'create_file', name: 'a' }],
    // overwrite/append take content by typeof, so the empty string is valid.
    ['overwrite_file', { target: 'a', content: '' }, { tool: 'overwrite_file', target: 'a', content: '' }],
    ['append_file', { target: 'a', content: 'b' }, { tool: 'append_file', target: 'a', content: 'b' }],
    ['move', { from: 'a', to: 'b' }, { tool: 'move', from: 'a', to: 'b' }],
    ['copy', { from: 'a', to: 'b' }, { tool: 'copy', from: 'a', to: 'b' }],
    ['trash', { target: 'a' }, { tool: 'trash', target: 'a' }],
    ['set_theme', { theme: 'dark' }, { tool: 'set_theme', theme: 'dark' }],
    ['set_wallpaper', { name: 'dusk' }, { tool: 'set_wallpaper', name: 'dusk' }],
    ['processes', {}, { tool: 'processes' }],
    ['kill_process', { target: 'terminal' }, { tool: 'kill_process', target: 'terminal' }],
    ['calculate', { expr: '1+1' }, { tool: 'calculate', expr: '1+1' }],
    ['tetris', { command: 'start', mode: 'sprint' }, { tool: 'tetris', command: 'start', mode: 'sprint' }],
    ['tetris', { command: 'pause' }, { tool: 'tetris', command: 'pause' }],
    ['hush', {}, { tool: 'hush' }],
  ];
  for (const [tool, args, intent] of valid) {
    it(`validates ${tool} ${JSON.stringify(args)}`, () => {
      expect(interpret(json(tool, args))).toEqual({ kind: 'tool', intent });
    });
  }

  const invalid: Array<[string, Record<string, unknown>]> = [
    ['open_anything', {}],
    ['window', { target: 'files' }], // missing action
    ['window', { action: 'focus' }], // missing target
    ['read_file', {}],
    ['find_file', {}], // missing name
    ['make_dir', {}],
    ['create_file', {}], // missing name
    ['overwrite_file', { target: 'a' }], // missing content
    ['overwrite_file', { content: 'x' }], // missing target
    ['overwrite_file', { target: 'a', content: 42 }], // content not a string
    ['append_file', { target: 'a' }],
    ['append_file', { content: 'x' }],
    ['move', { from: 'a' }],
    ['move', { to: 'b' }],
    ['copy', { from: 'a' }],
    ['copy', { to: 'b' }],
    ['trash', {}],
    ['set_theme', {}],
    ['set_theme', { theme: 'neon' }],
    ['set_theme', { theme: 42 }], // oneOf needs a string
    ['set_wallpaper', {}],
    ['kill_process', {}],
    ['calculate', {}],
    ['tetris', {}],
    ['tetris', { command: 'restart' }],
    ['tetris', { command: 42 }],
  ];
  for (const [tool, args] of invalid) {
    it(`rejects ${tool} ${JSON.stringify(args)}`, () => {
      expect(interpret(json(tool, args))).toBeNull();
    });
  }
});

// ------------------------------------------------------------- parser first

describe('parser-first ordering', () => {
  it('answers "what is 17 times 23" through the parser with no LLM call', async () => {
    const h = makeHarness({ llm: true });
    const agent = createAgent(h.options);
    const result = await agent.handle('what is 17 times 23');
    expect(result.say).toContain('391');
    expect(h.llmCalls).toHaveLength(0);
    expect(result.steps).toBe(1);
  });

  it('parses without any model at all', async () => {
    const h = makeHarness({ llm: false });
    const agent = createAgent(h.options);
    const result = await agent.handle('open the calculator');
    expect(result.say).toContain('calculator');
    expect(h.llmCalls).toHaveLength(0);
  });

  it('degrades honestly for open-ended questions with no model loaded', async () => {
    const h = makeHarness({ llm: false });
    const agent = createAgent(h.options);
    const result = await agent.handle('tell me a story about the sea');
    expect(result.steps).toBe(0);
    expect(result.say.toLowerCase()).toContain('language model');
    expect(h.llmCalls).toHaveLength(0);
  });

  it('returns an empty result for blank input', async () => {
    const h = makeHarness();
    const agent = createAgent(h.options);
    const result = await agent.handle('   ');
    expect(result).toEqual({ say: '', declined: false, steps: 0 });
  });
});

// -------------------------------------------------------------- LLM fallback

describe('LLM fallback', () => {
  it('answers a reply JSON in one step', async () => {
    const h = makeHarness({
      llm: true,
      script: [json('reply', {}, 'The sky is blue.')],
    });
    const agent = createAgent(h.options);
    const result = await agent.handle('why is the sky blue');
    expect(result.say).toBe('The sky is blue.');
    expect(h.llmCalls).toHaveLength(1);
    expect(result.steps).toBe(1);
  });

  it('sends the system prompt, history and the utterance, with low-temperature params', async () => {
    const history: AiChatMessage[] = [{ role: 'user', content: 'earlier question' }];
    const h = makeHarness({ llm: true, script: [json('reply', {}, 'ok')], history });
    const agent = createAgent(h.options);
    await agent.handle('hello there');
    const call = h.llmCalls[0];
    expect(call?.messages[0]?.role).toBe('system');
    expect(call?.messages[0]?.content).toContain('NovaOS');
    expect(call?.messages).toContainEqual({ role: 'user', content: 'earlier question' });
    expect(call?.messages[call.messages.length - 1]).toEqual({ role: 'user', content: 'hello there' });
    expect(call?.params?.temperature).toBe(0.1);
    expect(call?.params?.thinking).toBe(false);
  });

  it('lets settings override the generation params', async () => {
    const h = makeHarness({ llm: true, script: [json('reply', {}, 'ok')], genParams: { temperature: 0.5 } });
    const agent = createAgent(h.options);
    await agent.handle('hello');
    expect(h.llmCalls[0]?.params?.temperature).toBe(0.5);
  });

  it('executes a model-chosen tool', async () => {
    const h = makeHarness({
      llm: true,
      script: [
        json('create_file', { name: 'shopping', content: 'eggs' }, 'Done'),
        json('reply', {}, 'Created your shopping list.'),
      ],
    });
    const agent = createAgent(h.options);
    const result = await agent.handle('put eggs in a list for me');
    expect(h.fs.files.get('/home/user/shopping.txt')).toBe('eggs');
    expect(result.say).toBe('Created your shopping list.');
    expect(result.steps).toBe(2);
  });

  it('retries once after invalid JSON, then succeeds', async () => {
    const h = makeHarness({ llm: true, script: ['sure! here you go', json('reply', {}, 'Second time lucky.')] });
    const agent = createAgent(h.options);
    const result = await agent.handle('say something');
    expect(result.say).toBe('Second time lucky.');
    expect(h.llmCalls).toHaveLength(2);
    // The retry shows the model its own broken output and asks for JSON again.
    expect(h.llmCalls[1]?.messages[h.llmCalls[1]!.messages.length - 2]?.content).toBe('sure! here you go');
  });

  it('answers "I couldn\'t do that." after two invalid attempts', async () => {
    const h = makeHarness({ llm: true, script: ['not json at all', 'still not json'] });
    const agent = createAgent(h.options);
    const result = await agent.handle('do the thing');
    expect(result.say).toBe("I couldn't do that.");
    expect(h.llmCalls).toHaveLength(2);
  });

  it('rejects an invented tool name', async () => {
    const h = makeHarness({ llm: true, script: [json('launch_missiles', {}, 'Bye'), json('launch_missiles', {}, 'Bye')] });
    const agent = createAgent(h.options);
    // "fire the missiles please" misses the parser; the model invents a tool.
    const result = await agent.handle('fire the missiles please');
    expect(result.say).toBe("I couldn't do that.");
    expect(h.llmCalls).toHaveLength(2);
  });

  it('rejects wrongly typed args', async () => {
    const h = makeHarness({
      llm: true,
      script: [json('window', { target: 'files', action: 'explode' }), json('window', { target: 'files', action: 'explode' })],
    });
    const agent = createAgent(h.options);
    const result = await agent.handle('make the files window explode');
    expect(result.say).toBe("I couldn't do that.");
  });

  it('rejects a reply without a say', async () => {
    const h = makeHarness({ llm: true, script: ['{"tool": "reply", "args": {}}', '{"tool": "reply", "args": {}}'] });
    const agent = createAgent(h.options);
    const result = await agent.handle('chat please');
    expect(result.say).toBe("I couldn't do that.");
  });

  it('reports a generation failure without crashing', async () => {
    const h = makeHarness({ llm: true });
    const failing: LlmBridge = {
      loaded: () => true,
      generate: async () => {
        throw new SyscallError('EIO', 'worker died');
      },
      cancel: () => {},
    };
    const agent = createAgent({ ...h.options, llm: failing });
    const result = await agent.handle('what do you think');
    expect(result.say).toContain('could not answer');
  });
});

// ---------------------------------------------------------------- the loop

describe('the step loop', () => {
  it('feeds results back and stops on a reply', async () => {
    const h = makeHarness({
      llm: true,
      script: [json('make_dir', { name: 'projects' }), json('reply', {}, 'The projects folder is ready.')],
    });
    const agent = createAgent(h.options);
    const result = await agent.handle('set up a projects folder and tell me when it is done');
    expect(h.fs.dirs.has('/home/user/projects')).toBe(true);
    expect(result.say).toBe('The projects folder is ready.');
    expect(result.steps).toBe(2);
    // The second call carries the first result as feedback.
    const second = h.llmCalls[1];
    expect(second?.messages.some((m) => m.role === 'user' && m.content.startsWith('RESULT of make_dir'))).toBe(true);
  });

  it('caps at five steps', async () => {
    const script = Array.from({ length: MAX_STEPS }, () => json('list_apps', {}, 'Listing'));
    const h = makeHarness({ llm: true, script });
    const agent = createAgent(h.options);
    const result = await agent.handle('keep listing things forever');
    expect(result.steps).toBe(MAX_STEPS);
    expect(h.llmCalls).toHaveLength(MAX_STEPS);
    expect(result.say).toContain('five steps');
  });

  it('ends the turn when the user declines a confirmation', async () => {
    const h = makeHarness({
      llm: true,
      script: [json('trash', { target: 'notes.txt' }, 'Deleting')],
      files: { '/home/user/notes.txt': 'buy milk' },
      confirmResults: [false],
    });
    const agent = createAgent(h.options);
    // "get rid of my note" misses the parser, so the trash action is model-originated.
    const result = await agent.handle('get rid of my note');
    expect(result.declined).toBe(true);
    expect(result.say).toContain("didn't delete");
    expect(h.fs.files.has('/home/user/notes.txt')).toBe(true);
    expect(h.llmCalls).toHaveLength(1); // no second generate after a decline
  });

  it('routes model-originated destructive actions through the confirm gate', async () => {
    const h = makeHarness({
      llm: true,
      script: [json('trash', { target: 'notes.txt' }, 'Deleting'), json('reply', {}, 'Done.')],
      files: { '/home/user/notes.txt': 'buy milk' },
    });
    const agent = createAgent(h.options);
    const result = await agent.handle('get rid of my note');
    expect(h.asks).toHaveLength(1);
    expect(h.asks[0]?.action).toContain('/home/user/notes.txt');
    expect(h.fs.files.has('/home/user/notes.txt')).toBe(false);
    expect(result.say).toBe('Done.');
    expect(result.steps).toBe(2);
  });

  it('ends the turn on hush', async () => {
    const h = makeHarness({ llm: true, script: [json('hush', {}, 'Quiet.')] });
    const agent = createAgent(h.options);
    // Misses the parser's hush rule, so the model must pick hush itself.
    const result = await agent.handle('could you stop the noise');
    expect(result.steps).toBe(1);
    expect(h.llmCalls).toHaveLength(1);
    expect(result.say).toContain('quiet');
  });

  it('Stop halts the loop and cancels generation', async () => {
    const h = makeHarness({ llm: true });
    let cancelled = false;
    let release: ((value: string) => void) | null = null;
    const hanging: LlmBridge = {
      loaded: () => true,
      generate: () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
      cancel: () => {
        cancelled = true;
        release?.('');
      },
    };
    const agent = createAgent({ ...h.options, llm: hanging });
    const pending = agent.handle('think hard about everything');
    expect(agent.busy()).toBe(true);
    // A second utterance while busy is answered, not queued.
    const second = await agent.handle('anything');
    expect(second.say).toContain('still working');
    agent.stop();
    expect(cancelled).toBe(true);
    const result = await pending;
    expect(result.say).toBe('Stopped.');
    expect(agent.busy()).toBe(false);
  });
});

// ------------------------------------------------------------- turn state

describe('turn state', () => {
  it('resets sawRead each turn but keeps lastFile across turns', async () => {
    const h = makeHarness({
      files: { '/home/user/notes.txt': 'buy milk', '/home/user/other.txt': 'hello' },
    });
    const agent = createAgent(h.options);
    await agent.handle('read the note'); // parser: read_file notes.txt
    expect(agent.state.sawRead).toBe(true);
    expect(agent.state.lastFile).toBe('/home/user/notes.txt');
    // Next turn: a safe action must NOT confirm (sawRead reset), and
    // "open that note" still resolves through lastFile.
    await agent.handle('open the calculator');
    expect(agent.state.sawRead).toBe(false);
    expect(h.asks).toHaveLength(0);
  });

  it('confirms a non-read action after a read within the same turn', async () => {
    const h = makeHarness({
      llm: true,
      files: { '/home/user/notes.txt': 'buy milk' },
      script: [
        json('read_file', { target: 'notes.txt' }, 'Read'),
        json('open_anything', { target: 'calculator' }, 'Opening'),
        json('reply', {}, 'All done.'),
      ],
    });
    const agent = createAgent(h.options);
    // The model reads the note first; the following open_anything is no longer
    // in READ_ONLY_TOOLS, so the sawRead escalation makes it confirm (§4.3).
    const result = await agent.handle('check my note and then fire up the calculator');
    expect(h.asks).toHaveLength(1);
    expect(result.say).toBe('All done.');
    expect(result.steps).toBe(3);
  });
});

// ------------------------------------------------------------------ logging

describe('the action log', () => {
  it('records the user line and each action to the panel and the file', async () => {
    const h = makeHarness({ files: { '/home/user/notes.txt': 'buy milk' } });
    const agent = createAgent(h.options);
    await agent.handle('read the note');
    const log = h.fs.files.get(LOG_PATH) ?? '';
    expect(log).toContain('[2026-01-01T00:00:00.000Z] you: read the note');
    expect(log).toContain('read /home/user/notes.txt');
    expect(h.actions.some((line) => line.includes('you: read the note'))).toBe(true);
    // The directory was created on first write.
    expect(h.fs.dirs.has(LOG_DIR)).toBe(true);
  });

  it('keeps the log under the 64 KiB cap', async () => {
    const big = 'x'.repeat(LOG_CAP_BYTES + 1024);
    const h = makeHarness({ files: { [LOG_PATH]: big } });
    const agent = createAgent(h.options);
    await agent.handle('what is 2 + 2');
    const log = h.fs.files.get(LOG_PATH) ?? '';
    expect(log.length).toBeLessThanOrEqual(LOG_CAP_BYTES + 256);
    // The parser normalises "2 + 2" to "2+2" before the calculator runs.
    expect(log).toContain('calculate 2+2');
  });

  it('a broken log never breaks the turn', async () => {
    const h = makeHarness();
    // Point the log writes at a path that is a directory: fs.append fails.
    h.fs.dirs.add(LOG_PATH);
    const agent = createAgent(h.options);
    const result = await agent.handle('what is 1 + 1');
    expect(result.say).toContain('2');
  });
});

// ------------------------------------------------------------- agent extras

describe('agent options and Stop edges', () => {
  it('defaults now to Date.now when no clock is given', async () => {
    const h = makeHarness({ files: { '/home/user/notes.txt': 'buy milk' } });
    const options: AgentOptions = { ...h.options };
    delete options.now;
    const agent = createAgent(options);
    const result = await agent.handle('what is 1 + 1');
    expect(result.say).toContain('2');
    // The log timestamp comes from the real clock, not the harness NOW.
    const log = h.fs.files.get(LOG_PATH) ?? '';
    expect(log).not.toContain('[2026-01-01T00:00:00.000Z]');
  });

  it('passes editorDirty through to the tool context', async () => {
    const h = makeHarness({
      llm: true,
      files: { '/home/user/notes.txt': 'buy milk' },
      script: [
        json('append_file', { target: 'notes.txt', content: ' more' }, 'Appending'),
        json('reply', {}, 'All done.'),
      ],
    });
    const agent = createAgent({
      ...h.options,
      editorDirty: (path) => path === '/home/user/notes.txt',
    });
    const result = await agent.handle('add more to my note');
    expect(h.asks).toHaveLength(1);
    expect(h.asks[0]?.warning).toContain('unsaved changes');
    expect(result.say).toBe('All done.');
  });

  it('stop when idle is a no-op', () => {
    const h = makeHarness();
    const agent = createAgent(h.options);
    expect(() => agent.stop()).not.toThrow();
    expect(agent.busy()).toBe(false);
  });

  it('Stop during a confirmation ends the turn after the step', async () => {
    const h = makeHarness({
      llm: true,
      files: { '/home/user/notes.txt': 'buy milk' },
      script: [json('trash', { target: 'notes.txt' }, 'Deleting')],
    });
    let agentRef: Agent | null = null;
    const confirm: ConfirmGate = {
      ...h.options.confirm,
      ask: async () => {
        // Stop lands while the tool is mid-flight; the approved action still
        // finishes, then the loop ends with "Stopped." (plan §4.3).
        agentRef?.stop();
        return true;
      },
    };
    const agent = createAgent({ ...h.options, confirm });
    agentRef = agent;
    const result = await agent.handle('get rid of my note');
    expect(result.say).toBe('Stopped.');
    expect(h.fs.files.has('/home/user/notes.txt')).toBe(false);
  });

  it('Stop while generation fails ends the turn', async () => {
    const h = makeHarness({ llm: true });
    let agentRef: Agent | null = null;
    const failing: LlmBridge = {
      loaded: () => true,
      generate: async () => {
        agentRef?.stop();
        throw new Error('worker died');
      },
      cancel: () => {},
    };
    const agent = createAgent({ ...h.options, llm: failing });
    agentRef = agent;
    const result = await agent.handle('what do you think');
    expect(result.say).toBe('Stopped.');
  });
});
