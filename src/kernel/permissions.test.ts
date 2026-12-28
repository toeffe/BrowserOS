// Permission enforcement tests: the manifest × method matrix. These cover the
// Definition-of-Done requirement that an app without a file permission is
// refused filesystem access, and that the runtime permission map stays
// consistent with the typed syscall table.

import { describe, expect, it } from 'vitest';
import { checkCall, requiredCapabilities } from './permissions';
import {
  SYSCALL_METHODS,
  SYSCALL_PERMISSIONS,
  type AppManifest,
  type Capability,
  type SysMethod,
} from './syscalls';

const ALL_CAPS: Capability[] = [
  'fs.read',
  'fs.write',
  'fs.delete',
  'proc.view',
  'proc.control',
  'proc.spawn',
  'notify',
  'storage',
  'storage.admin',
  'ui.dialog',
  'ui.launch',
  'ui.windows',
  'ui.appearance',
  'ai.llm',
  'ai.speech',
  'ai.mic',
];

function manifestWith(permissions: Capability[]): AppManifest {
  return { id: 'test-app', name: 'Test', icon: '', description: '', keywords: [], permissions };
}

describe('checkCall', () => {
  it('allows every method when the manifest declares all capabilities', () => {
    const manifest = manifestWith(ALL_CAPS);
    for (const method of SYSCALL_METHODS) {
      const result = checkCall(manifest, method, SYSCALL_PERMISSIONS[method]);
      expect(result.ok).toBe(true);
    }
  });

  it('denies every capability-requiring method for an empty manifest and names what is missing', () => {
    const manifest = manifestWith([]);
    for (const method of SYSCALL_METHODS) {
      const spec = SYSCALL_PERMISSIONS[method];
      if (spec === null) continue; // kernel-internal, covered by the next test
      const result = checkCall(manifest, method, spec);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('EPERM');
        expect(result.missing).toEqual(requiredCapabilities(method, spec));
        expect(result.missing.length).toBeGreaterThan(0);
      }
    }
  });

  it('allows kernel-internal methods (null permission) for any manifest, even an empty one', () => {
    const internal = SYSCALL_METHODS.filter((method) => SYSCALL_PERMISSIONS[method] === null);
    expect(internal.length).toBeGreaterThan(0); // proc.me, sys.exit, sys.ping
    for (const method of internal) {
      const result = checkCall(manifestWith([]), method, null);
      expect(result.ok).toBe(true);
    }
  });

  it('requires every capability of multi-capability methods (fs.copy needs read AND write)', () => {
    const spec = SYSCALL_PERMISSIONS['fs.copy'];
    expect(spec).toEqual(['fs.read', 'fs.write']);
    const denied = checkCall(manifestWith(['fs.read']), 'fs.copy', spec);
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.missing).toEqual(['fs.write']);
    const partialOtherWay = checkCall(manifestWith(['fs.write']), 'fs.copy', spec);
    expect(partialOtherWay.ok).toBe(false);
    if (!partialOtherWay.ok) expect(partialOtherWay.missing).toEqual(['fs.read']);
    expect(checkCall(manifestWith(['fs.read', 'fs.write']), 'fs.copy', spec).ok).toBe(true);
  });

  it('refuses filesystem access for an app without fs permissions (the DoD case)', () => {
    const reader = manifestWith(['fs.read']);
    const writer = manifestWith(['fs.write']);
    const forReader = checkCall(reader, 'fs.write', SYSCALL_PERMISSIONS['fs.write']);
    const forWriter = checkCall(writer, 'fs.read', SYSCALL_PERMISSIONS['fs.read']);
    expect(forReader.ok).toBe(false);
    expect(forWriter.ok).toBe(false);
    // Deleting is its own capability, not implied by writing.
    const deleter = manifestWith(['fs.write']);
    const unlink = checkCall(deleter, 'fs.unlink', SYSCALL_PERMISSIONS['fs.unlink']);
    expect(unlink.ok).toBe(false);
    if (!unlink.ok) expect(unlink.missing).toEqual(['fs.delete']);
  });

  it('a capability not required by the method is irrelevant', () => {
    const manifest = manifestWith(['notify', 'storage.admin']);
    expect(checkCall(manifest, 'proc.me', null).ok).toBe(true);
    const extra = manifestWith(['fs.read', 'ui.dialog']);
    const result = checkCall(extra, 'notify.show', SYSCALL_PERMISSIONS['notify.show']);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.missing).toEqual(['notify']);
  });

  it('window control needs ui.windows; appearance needs ui.appearance', () => {
    const uiAppsOnly = manifestWith(['ui.dialog', 'ui.launch']);
    const windowsDenied = checkCall(uiAppsOnly, 'ui.windows', SYSCALL_PERMISSIONS['ui.windows']);
    expect(windowsDenied.ok).toBe(false);
    if (!windowsDenied.ok) expect(windowsDenied.missing).toEqual(['ui.windows']);
    const appearanceDenied = checkCall(uiAppsOnly, 'ui.appearance', SYSCALL_PERMISSIONS['ui.appearance']);
    expect(appearanceDenied.ok).toBe(false);
    if (!appearanceDenied.ok) expect(appearanceDenied.missing).toEqual(['ui.appearance']);
    // The control method itself shares the capability.
    expect(checkCall(manifestWith(['ui.windows']), 'ui.window', SYSCALL_PERMISSIONS['ui.window']).ok).toBe(true);
    expect(checkCall(manifestWith(['ui.launch']), 'ui.apps', SYSCALL_PERMISSIONS['ui.apps']).ok).toBe(true);
  });

  it('ai methods need their own capability: llm, speech and mic are independent', () => {
    const llmOnly = manifestWith(['ai.llm']);
    expect(checkCall(llmOnly, 'ai.load', SYSCALL_PERMISSIONS['ai.load']).ok).toBe(true);
    expect(checkCall(llmOnly, 'ai.generate', SYSCALL_PERMISSIONS['ai.generate']).ok).toBe(true);
    expect(checkCall(llmOnly, 'ai.cancel', SYSCALL_PERMISSIONS['ai.cancel']).ok).toBe(true);
    const speakDenied = checkCall(llmOnly, 'ai.speak', SYSCALL_PERMISSIONS['ai.speak']);
    expect(speakDenied.ok).toBe(false);
    if (!speakDenied.ok) expect(speakDenied.missing).toEqual(['ai.speech']);
    const micDenied = checkCall(llmOnly, 'ai.listen', SYSCALL_PERMISSIONS['ai.listen']);
    expect(micDenied.ok).toBe(false);
    if (!micDenied.ok) expect(micDenied.missing).toEqual(['ai.mic']);
    // Speech capabilities cannot reach the LLM.
    const speechOnly = manifestWith(['ai.speech']);
    const genDenied = checkCall(speechOnly, 'ai.generate', SYSCALL_PERMISSIONS['ai.generate']);
    expect(genDenied.ok).toBe(false);
    if (!genDenied.ok) expect(genDenied.missing).toEqual(['ai.llm']);
  });
});

describe('syscall table consistency', () => {
  it('SYSCALL_METHODS covers the full documented method list', () => {
    const expected: SysMethod[] = [
      'fs.read',
      'fs.write',
      'fs.append',
      'fs.stat',
      'fs.readdir',
      'fs.mkdir',
      'fs.rmdir',
      'fs.unlink',
      'fs.rename',
      'fs.copy',
      'fs.trash',
      'fs.watch',
      'fs.unwatch',
      'proc.ps',
      'proc.kill',
      'proc.spawn',
      'proc.me',
      'sys.exit',
      'sys.ping',
      'notify.show',
      'storage.usage',
      'storage.reset',
      'ui.confirm',
      'ui.open',
      'ui.apps',
      'ui.windows',
      'ui.window',
      'ui.appearance',
      'ai.load',
      'ai.generate',
      'ai.cancel',
      'ai.speak',
      'ai.hush',
      'ai.listen',
    ];
    expect(SYSCALL_METHODS).toEqual(expected);
  });

  it('every permission entry is well-formed (null, a capability, or a non-empty list)', () => {
    for (const method of SYSCALL_METHODS) {
      const spec = SYSCALL_PERMISSIONS[method];
      const wellFormed =
        spec === null ||
        typeof spec === 'string' ||
        (Array.isArray(spec) && spec.length > 0 && spec.every((cap) => typeof cap === 'string'));
      expect(wellFormed).toBe(true);
    }
  });
});
