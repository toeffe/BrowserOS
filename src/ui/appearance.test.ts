// Appearance logic tests. The manager touches the DOM when applying themes,
// so the tests cover the pure parts: theme cycling order and wallpaper id
// validation. DOM application is exercised by the e2e suite (phase 6).

import { describe, it, expect } from 'vitest';
import { nextTheme, isWallpaperId } from './appearance';

describe('theme cycling', () => {
  it('cycles system -> light -> dark -> system', () => {
    expect(nextTheme('system')).toBe('light');
    expect(nextTheme('light')).toBe('dark');
    expect(nextTheme('dark')).toBe('system');
  });
});

describe('wallpaper ids', () => {
  it('accepts known presets and rejects unknown ids', () => {
    // 'dusk' is the default preset defined in appearance.ts.
    expect(isWallpaperId('dusk')).toBe(true);
    expect(isWallpaperId('grid')).toBe(true);
    expect(isWallpaperId('nope')).toBe(false);
    expect(isWallpaperId('')).toBe(false);
  });
});
