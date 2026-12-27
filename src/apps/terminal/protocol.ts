// The terminal's wire protocol between the main-thread UI glue and the
// shell worker. Keystrokes travel glue -> kernel push (topic 'ui') -> worker;
// render commands travel worker -> kernel `app` message -> glue. Both sides
// narrow `unknown` payloads at the boundary, so these types are the contract.

/** One keystroke event, as produced by the glue's keydown listener. */
export type Keystroke =
  | { kind: 'key'; key: string }
  | { kind: 'backspace' }
  | { kind: 'enter' }
  | { kind: 'tab' }
  | { kind: 'ctrl-c' };

/**
 * A render command for the glue.
 * - `print` appends text to the screen; '\n' ends the line and '\x0c' clears
 *   the whole screen (the `clear` built-in's protocol).
 * - `erase` removes the last character of the current line (Backspace).
 * - `prompt` closes the current line and opens a fresh one showing `text`
 *   as the prompt; everything typed afterwards lands after it.
 */
export type RenderCommand =
  | { kind: 'print'; text: string }
  | { kind: 'erase' }
  | { kind: 'prompt'; text: string };
