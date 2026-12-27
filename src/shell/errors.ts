// Shell-level errors: syntax problems from the tokenizer/parser and usage
// complaints from built-ins. Everything carries a human-readable message;
// the executor renders it as `sh: <message>` on stderr.

export class ShellError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ShellError';
  }
}