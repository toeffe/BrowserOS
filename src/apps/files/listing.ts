// Pure listing helpers for the Files app: sorting, type labels and the
// size/date formatting shared by the worker and the glue. No DOM, no kernel
// — everything here is deterministic so it can be unit tested directly.

import type { DirEntry } from '../../kernel/syscalls';
import type { SortDir, SortKey } from './protocol';

/** Explorer-style type description for one entry. */
export function typeLabel(entry: DirEntry): string {
  if (entry.type === 'dir') return 'File folder';
  const dot = entry.name.lastIndexOf('.');
  const ext = dot === -1 ? '' : entry.name.slice(dot + 1).toLowerCase();
  switch (ext) {
    case 'txt':
      return 'Text document';
    case 'md':
      return 'Markdown document';
    case 'json':
      return 'JSON document';
    case 'svg':
    case 'png':
    case 'jpg':
    case 'jpeg':
    case 'gif':
    case 'webp':
      return 'Image';
    default:
      return 'File';
  }
}

/** "512 B", "1.5 KB", "2.0 MB" — Explorer-ish, binary steps. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** "12/27/2026, 3:04 PM" — local-time date plus short clock, like Explorer. */
export function formatDate(mtime: number): string {
  const date = new Date(mtime);
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const year = date.getFullYear();
  const hours = date.getHours();
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const suffix = hours < 12 ? 'AM' : 'PM';
  const hour12 = hours % 12 === 0 ? 12 : hours % 12;
  return `${String(month).padStart(2, '0')}/${String(day).padStart(2, '0')}/${String(year)}, ${String(hour12)}:${minutes} ${suffix}`;
}

/**
 * Sort a listing the way File Explorer does: folders stay on top when
 * sorting by name (and flip to the bottom on a descending name sort, like
 * the real thing); every other key compares all entries alike, with a
 * name tiebreak so the order is stable.
 */
export function sortEntries(entries: DirEntry[], key: SortKey, dir: SortDir): DirEntry[] {
  const factor = dir === 'asc' ? 1 : -1;
  const sorted = [...entries];
  sorted.sort((a, b) => {
    if (key === 'name' && a.type !== b.type) return (a.type === 'dir' ? -1 : 1) * factor;
    const cmp = compareByKey(a, b, key);
    if (cmp !== 0) return cmp * factor;
    return a.name.localeCompare(b.name);
  });
  return sorted;
}

function compareByKey(a: DirEntry, b: DirEntry, key: SortKey): number {
  switch (key) {
    case 'name':
      return a.name.localeCompare(b.name);
    case 'mtime':
      return a.mtime - b.mtime;
    case 'size':
      return a.size - b.size;
    case 'type':
      if (a.type === b.type) return a.name.localeCompare(b.name);
      return a.type === 'dir' ? -1 : 1; // "File folder" sorts before any file
  }
}
