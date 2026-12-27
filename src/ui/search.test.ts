// Launcher search: pure registry filtering, tested without any DOM.

import { describe, it, expect } from 'vitest';
import { filterApps } from './search';
import type { AppManifest } from '../kernel/syscalls';

function manifest(id: string, name: string, keywords: string[]): AppManifest {
  return {
    id,
    name,
    icon: '',
    description: `${name} app`,
    keywords,
    permissions: [],
  };
}

const apps: AppManifest[] = [
  manifest('terminal', 'Terminal', ['shell', 'command', 'console']),
  manifest('files', 'Files', ['browser', 'folders']),
  manifest('editor', 'Text Editor', ['write', 'notes', 'document']),
  manifest('spin', 'Spin', ['cpu', 'burn', 'hang']),
];

describe('filterApps', () => {
  it('returns everything for an empty or whitespace query', () => {
    expect(filterApps(apps, '')).toHaveLength(4);
    expect(filterApps(apps, '   ')).toHaveLength(4);
    expect(filterApps(apps, '')).toEqual(apps);
  });

  it('matches case-insensitively on name and keywords', () => {
    expect(filterApps(apps, 'term').map((app) => app.id)).toEqual(['terminal']);
    expect(filterApps(apps, 'CPU').map((app) => app.id)).toEqual(['spin']);
    expect(filterApps(apps, 'notes').map((app) => app.id)).toEqual(['editor']);
  });

  it('matches on id even when the name does not contain it', () => {
    expect(filterApps(apps, 'spin').map((app) => app.id)).toEqual(['spin']);
    expect(filterApps(apps, 'files').map((app) => app.id)).toEqual(['files']);
  });

  it('ranks name-prefix matches before substring matches', () => {
    // "Files" starts with the term (rank 0); "Open File Manager" only
    // contains it (rank 2) — prefix must win regardless of registry order.
    const withManager = [...apps, manifest('open-file-manager', 'Open File Manager', ['files'])];
    expect(filterApps(withManager, 'file').map((app) => app.id)).toEqual(['files', 'open-file-manager']);
  });

  it('requires every term of a multi-term query to match somewhere', () => {
    expect(filterApps(apps, 'shell console').map((app) => app.id)).toEqual(['terminal']);
    expect(filterApps(apps, 'terminal folders')).toHaveLength(0);
  });

  it('returns nothing when no app matches', () => {
    expect(filterApps(apps, 'zzz')).toHaveLength(0);
  });

  it('keeps registry order for equal ranks', () => {
    const twins = [
      manifest('a', 'Kata', ['common']),
      manifest('b', 'Bata', ['common']),
    ];
    expect(filterApps(twins, 'common').map((app) => app.id)).toEqual(['a', 'b']);
  });
});
