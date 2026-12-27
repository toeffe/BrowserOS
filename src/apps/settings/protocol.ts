// The Settings app's wire protocol. Appearance (theme + wallpaper) is
// applied entirely on the main thread by the glue, which holds the
// AppearanceManager; the worker only owns the storage syscalls (usage report
// and the confirmed factory reset).

/** Worker -> glue: current storage usage, or a reset outcome, or an error. */
export type SettingsToGlue =
  | { kind: 'usage'; usage: number; quota: number; reported: boolean }
  | { kind: 'reset-done' }
  | { kind: 'status'; message: string; level: 'info' | 'error' };

/** Glue -> worker: ask for a fresh usage report, or run the reset. */
export type SettingsToWorker = { kind: 'usage' } | { kind: 'reset' };
