// The Text Editor's wire protocol. The worker owns the file (read at boot
// from the launch args, written on save); the glue owns the textarea and the
// toolbar. Text travels glue -> worker on save; the loaded file and status
// messages travel worker -> glue.

/** Worker -> glue: the file's initial contents (or an empty new file). */
export interface EditorLoad {
  kind: 'load';
  path: string;
  text: string;
  /** True when the file did not exist yet; the first save creates it. */
  missing: boolean;
}

/** Worker -> glue: a status line for the toolbar (saved, error, ...). */
export interface EditorStatus {
  kind: 'status';
  message: string;
  level: 'info' | 'ok' | 'error';
}

/** Glue -> worker: persist the textarea's contents. */
export interface EditorSave {
  kind: 'save';
  text: string;
}

export type EditorToWorker = EditorSave;
export type EditorToGlue = EditorLoad | EditorStatus;
