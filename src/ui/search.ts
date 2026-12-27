// Launcher search over the app registry. Pure logic, no DOM: the launcher
// renders whatever this returns. Matching is case-insensitive substring over
// id, name, keywords and description; a multi-term query must match every
// term somewhere. Ranking prefers name-prefix hits, then name substring,
// then anything else — stable, so registry order breaks ties.

import type { AppManifest } from '../kernel/syscalls';

interface Scored {
  app: AppManifest;
  /** Lower is better; Infinity means no match. */
  rank: number;
}

function haystack(app: AppManifest): string {
  return `${app.id} ${app.name} ${app.keywords.join(' ')} ${app.description}`.toLowerCase();
}

function rank(app: AppManifest, terms: readonly string[]): number {
  const id = app.id.toLowerCase();
  const name = app.name.toLowerCase();
  for (const term of terms) {
    if (!haystack(app).includes(term)) return Infinity;
  }
  // Every term matched somewhere; now score the best kind of match.
  if (terms.some((term) => name.startsWith(term))) return 0;
  if (terms.some((term) => id.startsWith(term))) return 1;
  if (terms.some((term) => name.includes(term))) return 2;
  return 3;
}

/**
 * Apps matching `query`, best match first. An empty or whitespace-only query
 * matches everything (the launcher shows the full registry).
 */
export function filterApps(apps: readonly AppManifest[], query: string): AppManifest[] {
  const terms = query.toLowerCase().trim().split(/\s+/).filter((term) => term.length > 0);
  if (terms.length === 0) return [...apps];
  const scored: Scored[] = [];
  for (const app of apps) {
    const value = rank(app, terms);
    if (value !== Infinity) scored.push({ app, rank: value });
  }
  scored.sort((a, b) => a.rank - b.rank);
  return scored.map((entry) => entry.app);
}
