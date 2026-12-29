// The app registry: every installable app has a manifest here, and worker
// URLs are resolved here too. The `new Worker(new URL(...))` calls must stay
// in this exact literal shape — Vite statically scans for them to bundle
// each worker as its own chunk (dev and production builds alike).

import type { AppManifest } from '../kernel/syscalls';

export const SPIN_MANIFEST: AppManifest = {
  id: 'spin',
  name: 'Spin (Hang Test)',
  icon:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">' +
    '<path d="M12 3a9 9 0 1 1-9 9"/>' +
    '<path d="M12 7a5 5 0 1 1-5 5"/>' +
    '</svg>',
  description: 'A CPU-bound process used to demonstrate hang detection and forced termination.',
  keywords: ['cpu', 'burn', 'hang', 'demo', 'stress'],
  permissions: [],
};

export const TERMINAL_MANIFEST: AppManifest = {
  id: 'terminal',
  name: 'Terminal',
  icon:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="2" y="3" width="20" height="18" rx="2"/>' +
    '<path d="M7 9l4 4-4 4"/>' +
    '<path d="M13 17h4"/>' +
    '</svg>',
  description:
    'A shell with pipes, redirection, variables, history and tab completion. ' +
    'Runs commands in its own worker; file access goes through the kernel.',
  keywords: ['shell', 'terminal', 'console', 'sh', 'cli', 'command'],
  permissions: ['fs.read', 'fs.write', 'fs.delete', 'proc.view', 'proc.control', 'proc.spawn'],
};

export const FILES_MANIFEST: AppManifest = {
  id: 'files',
  name: 'Files',
  icon:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>' +
    '<path d="M3 11h18"/>' +
    '</svg>',
  description:
    'Browse the virtual file system. Navigate directories, create files, ' +
    'and open text files in the Text Editor.',
  keywords: ['files', 'folders', 'directory', 'browser', 'explorer', 'vfs'],
  permissions: ['fs.read', 'fs.write', 'fs.delete', 'ui.dialog'],
};

export const EDITOR_MANIFEST: AppManifest = {
  id: 'editor',
  name: 'Text Editor',
  icon:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M4 20h16"/>' +
    '<path d="M6 16l8-8 4 4-8 8-4 4z"/>' +
    '<path d="M14 4l6 6"/>' +
    '</svg>',
  description:
    'Edit text files. Ctrl+S saves; a missing path starts an empty buffer ' +
    'that Save creates.',
  keywords: ['editor', 'text', 'write', 'notes', 'edit', 'txt'],
  permissions: ['fs.read', 'fs.write'],
};

export const SETTINGS_MANIFEST: AppManifest = {
  id: 'settings',
  name: 'Settings',
  icon:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<circle cx="12" cy="12" r="3"/>' +
    '<path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9L17 7M7 17l-2.1 2.1"/>' +
    '</svg>',
  description:
    'Theme, wallpaper, storage usage and the factory reset. Appearance ' +
    'applies instantly; storage actions run through the kernel.',
  keywords: ['settings', 'preferences', 'theme', 'appearance', 'wallpaper', 'storage', 'reset'],
  permissions: ['storage', 'storage.admin', 'ui.dialog'],
};

export const TASKMANAGER_MANIFEST: AppManifest = {
  id: 'taskmanager',
  name: 'Task Manager',
  icon:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="3" y="3" width="18" height="18" rx="2"/>' +
    '<path d="M7 15l3-5 3 4 3-6"/>' +
    '</svg>',
  description:
    'Every running process with its state and uptime. End asks a process to ' +
    'quit (SIGTERM); Force End terminates it immediately (SIGKILL).',
  keywords: ['tasks', 'processes', 'monitor', 'kill', 'end', 'cpu', 'performance'],
  permissions: ['proc.view', 'proc.control'],
};

export const CALCULATOR_MANIFEST: AppManifest = {
  id: 'calculator',
  name: 'Calculator',
  icon:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="4" y="2" width="16" height="20" rx="2"/>' +
    '<path d="M8 6h8"/>' +
    '<path d="M8 10h2M14 10h2M8 14h2M14 14h2M8 18h8"/>' +
    '</svg>',
  description:
    'Evaluate arithmetic expressions: + - * / % ^, parentheses and unary ' +
    'minus. The maths runs in the app\'s worker, unit tested.',
  keywords: ['calculator', 'math', 'arithmetic', 'compute', 'numbers'],
  permissions: [],
  defaultSize: { w: 340, h: 540 },
};

export const IMAGEVIEWER_MANIFEST: AppManifest = {
  id: 'imageviewer',
  name: 'Image Viewer',
  icon:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="3" y="4" width="18" height="16" rx="2"/>' +
    '<circle cx="9" cy="10" r="2"/>' +
    '<path d="M4 19l5-5 3 3 4-4 4 4"/>' +
    '</svg>',
  description:
    'Open SVG files from the virtual file system and view them. The viewer ' +
    'renders SVG documents; other files are refused with a clear message.',
  keywords: ['image', 'picture', 'svg', 'view', 'photo', 'viewer'],
  permissions: ['fs.read'],
};

export const SNAKE_MANIFEST: AppManifest = {
  id: 'snake',
  name: 'Snake',
  icon:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M4 4h8v4H8v4h4v4h-4v4H4"/>' +
    '<circle cx="18" cy="6" r="2" fill="currentColor" stroke="none"/>' +
    '</svg>',
  description:
    'The classic board game. Steer with arrow keys or WASD; eat food to ' +
    'grow. The rules are pure logic with unit tests.',
  keywords: ['snake', 'game', 'arcade', 'classic', 'play'],
  permissions: [],
  defaultSize: { w: 520, h: 600 },
};

export const TETRIS_MANIFEST: AppManifest = {
  id: 'tetris',
  name: 'VibeTrisimo',
  icon:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M3 3h6v6H3z"/>' +
    '<path d="M9 3h6v12h-6z"/>' +
    '<path d="M15 9h6v6h-6z"/>' +
    '<path d="M3 15h6v6H3z"/>' +
    '</svg>',
  description:
    'The classic block-stacking game: four solo modes (marathon, sprint, ' +
    'ultra, zen) plus multiplayer rooms with invite links. Play with the ' +
    'keyboard or the on-screen touch pads.',
  keywords: ['tetris', 'game', 'multiplayer', 'blocks', 'arcade', 'puzzle'],
  permissions: [],
  defaultSize: { w: 960, h: 720 },
  singleInstance: true,
};

/**
 * Nova, the assistant (docs/INTEGRATION_PLAN.md §4). Single instance: one
 * worker owns the mic session, the loaded model and the chat history. No
 * `storage` capability — chats and settings are files under
 * /home/user/.assistant/, written through fs. Restored windows never load a
 * model or open the mic on their own.
 */
export const ASSISTANT_MANIFEST: AppManifest = {
  id: 'assistant',
  name: 'Assistant',
  icon:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="5" y="7" width="14" height="12" rx="3"/>' +
    '<path d="M12 7V4"/>' +
    '<circle cx="12" cy="3" r="1" fill="currentColor" stroke="none"/>' +
    '<path d="M9 12h.01M15 12h.01"/>' +
    '<path d="M9.5 16h5"/>' +
    '</svg>',
  description:
    'Nova — the voice and text assistant. Opens apps, writes notes, snaps ' +
    'windows, does maths and answers questions; destructive actions always ' +
    'ask first. Typed commands work without any model.',
  keywords: ['assistant', 'nova', 'voice', 'ai', 'agent', 'helper', 'chat'],
  permissions: [
    'fs.read',
    'fs.write',
    'fs.delete',
    'proc.view',
    'proc.control',
    'ui.launch',
    'ui.windows',
    'ui.appearance',
    'notify',
    'ai.llm',
    'ai.speech',
    'ai.mic',
  ],
  defaultSize: { w: 420, h: 600 },
  singleInstance: true,
};

/**
 * Headless harness for the ai syscalls — dev/test builds only (the gate
 * below), so the production launcher never lists it. The e2e suite drives
 * ai.load/generate/speak/listen/cancel through it and kills it to prove the
 * mic is released (docs/INTEGRATION_PLAN.md §3).
 */
export const AI_TEST_MANIFEST: AppManifest = {
  id: 'ai-test',
  name: 'AI Test',
  icon:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="9" y="2" width="6" height="12" rx="3"/>' +
    '<path d="M5 10a7 7 0 0 0 14 0"/>' +
    '<path d="M12 17v5"/>' +
    '</svg>',
  description: 'Drives the ai syscalls for the test suite. Not part of the normal desktop.',
  keywords: ['ai', 'test', 'llm', 'speech', 'microphone'],
  permissions: ['ai.llm', 'ai.speech', 'ai.mic'],
};

/** True in `vite dev` and in the e2e `--mode test` build, never in production. */
const DEV_OR_TEST = import.meta.env.DEV || import.meta.env.MODE === 'test';

const MANIFESTS: Record<string, AppManifest> = {
  spin: SPIN_MANIFEST,
  terminal: TERMINAL_MANIFEST,
  files: FILES_MANIFEST,
  editor: EDITOR_MANIFEST,
  settings: SETTINGS_MANIFEST,
  taskmanager: TASKMANAGER_MANIFEST,
  calculator: CALCULATOR_MANIFEST,
  imageviewer: IMAGEVIEWER_MANIFEST,
  snake: SNAKE_MANIFEST,
  tetris: TETRIS_MANIFEST,
  assistant: ASSISTANT_MANIFEST,
  ...(DEV_OR_TEST && { 'ai-test': AI_TEST_MANIFEST }),
};

export function getManifest(appId: string): AppManifest | undefined {
  return Object.hasOwn(MANIFESTS, appId) ? MANIFESTS[appId] : undefined;
}

export function listManifests(): AppManifest[] {
  return Object.values(MANIFESTS);
}

/**
 * Start the worker module for an app. Only ever called with an id that has a
 * manifest here, so the default branch is defensive, not a normal path.
 */
export function createAppWorker(appId: string): Worker {
  switch (appId) {
    case 'spin':
      return new Worker(new URL('./spin/index.ts', import.meta.url), { type: 'module' });
    case 'terminal':
      return new Worker(new URL('./terminal/index.ts', import.meta.url), { type: 'module' });
    case 'files':
      return new Worker(new URL('./files/index.ts', import.meta.url), { type: 'module' });
    case 'editor':
      return new Worker(new URL('./editor/index.ts', import.meta.url), { type: 'module' });
    case 'settings':
      return new Worker(new URL('./settings/index.ts', import.meta.url), { type: 'module' });
    case 'taskmanager':
      return new Worker(new URL('./taskmanager/index.ts', import.meta.url), { type: 'module' });
    case 'calculator':
      return new Worker(new URL('./calculator/index.ts', import.meta.url), { type: 'module' });
    case 'imageviewer':
      return new Worker(new URL('./imageviewer/index.ts', import.meta.url), { type: 'module' });
    case 'snake':
      return new Worker(new URL('./snake/index.ts', import.meta.url), { type: 'module' });
    case 'tetris':
      return new Worker(new URL('./tetris/index.ts', import.meta.url), { type: 'module' });
    case 'assistant':
      return new Worker(new URL('./assistant/index.ts', import.meta.url), { type: 'module' });
    // Dev/test harness only — its manifest is gated out of production builds,
    // so the launcher can never reach this case there.
    case 'ai-test':
      return new Worker(new URL('./aitest/index.ts', import.meta.url), { type: 'module' });
    default:
      throw new Error(`no worker module is registered for app "${appId}"`);
  }
}
