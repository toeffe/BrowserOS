import { describe, it, expect } from 'vitest';
import { formatDate, formatSize, sortEntries, typeLabel } from './listing';
import type { DirEntry } from '../../kernel/syscalls';

function entry(name: string, type: 'file' | 'dir', size: number, mtime: number): DirEntry {
  return { name, type, size, mtime };
}

describe('sortEntries', () => {
  const mixed = [
    entry('banana.txt', 'file', 20, 300),
    entry('Apps', 'dir', 0, 100),
    entry('apple.txt', 'file', 10, 200),
    entry('zebra.txt', 'file', 30, 400),
  ];

  it('keeps folders on top when sorting by name, ascending', () => {
    const sorted = sortEntries(mixed, 'name', 'asc');
    expect(sorted.map((item) => item.name)).toEqual(['Apps', 'apple.txt', 'banana.txt', 'zebra.txt']);
  });

  it('flips folders to the bottom on a descending name sort, like Explorer', () => {
    const sorted = sortEntries(mixed, 'name', 'desc');
    expect(sorted.map((item) => item.name)).toEqual(['zebra.txt', 'banana.txt', 'apple.txt', 'Apps']);
  });

  it('sorts by modification time', () => {
    const sorted = sortEntries(mixed, 'mtime', 'asc');
    expect(sorted.map((item) => item.name)).toEqual(['Apps', 'apple.txt', 'banana.txt', 'zebra.txt']);
  });

  it('sorts by size', () => {
    const sorted = sortEntries(mixed, 'size', 'asc');
    expect(sorted.map((item) => item.name)).toEqual(['Apps', 'apple.txt', 'banana.txt', 'zebra.txt']);
  });

  it('sorts by type: file folders before any file', () => {
    const sorted = sortEntries(mixed, 'type', 'asc');
    expect(sorted[0]?.name).toBe('Apps');
    expect(sorted.slice(1).map((item) => item.name)).toEqual(['apple.txt', 'banana.txt', 'zebra.txt']);
  });

  it('does not mutate the input listing', () => {
    const input = [...mixed];
    sortEntries(input, 'name', 'asc');
    expect(input).toEqual(mixed);
  });

  it('falls back to name order for equal keys', () => {
    const same = [entry('b.txt', 'file', 5, 1), entry('a.txt', 'file', 5, 1)];
    expect(sortEntries(same, 'size', 'asc').map((item) => item.name)).toEqual(['a.txt', 'b.txt']);
  });
});

describe('typeLabel', () => {
  it('calls directories "File folder"', () => {
    expect(typeLabel(entry('pictures', 'dir', 0, 0))).toBe('File folder');
  });

  it('describes known extensions', () => {
    expect(typeLabel(entry('notes.txt', 'file', 1, 0))).toBe('Text document');
    expect(typeLabel(entry('logo.svg', 'file', 1, 0))).toBe('Image');
    expect(typeLabel(entry('README.md', 'file', 1, 0))).toBe('Markdown document');
    expect(typeLabel(entry('config.json', 'file', 1, 0))).toBe('JSON document');
  });

  it('is case-insensitive and falls back to "File"', () => {
    expect(typeLabel(entry('PHOTO.SVG', 'file', 1, 0))).toBe('Image');
    expect(typeLabel(entry('issue', 'file', 1, 0))).toBe('File');
    expect(typeLabel(entry('archive.tar.gz', 'file', 1, 0))).toBe('File');
  });
});

describe('formatSize', () => {
  it('uses binary steps with one decimal', () => {
    expect(formatSize(0)).toBe('0 B');
    expect(formatSize(512)).toBe('512 B');
    expect(formatSize(1024)).toBe('1.0 KB');
    expect(formatSize(1536)).toBe('1.5 KB');
    expect(formatSize(1024 * 1024)).toBe('1.0 MB');
    expect(formatSize(3 * 1024 * 1024 * 1024)).toBe('3.0 GB');
  });
});

describe('formatDate', () => {
  it('renders local date and a 12-hour clock', () => {
    // Constructed in local time so the assertion holds in any timezone.
    const noon = new Date(2026, 11, 27, 15, 4).getTime();
    expect(formatDate(noon)).toBe('12/27/2026, 3:04 PM');
    const midnight = new Date(2026, 0, 1, 0, 0).getTime();
    expect(formatDate(midnight)).toBe('01/01/2026, 12:00 AM');
  });
});
