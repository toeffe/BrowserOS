// The confirmation gate (docs/INTEGRATION_PLAN.md §4.3). Confirmation is
// enforced in code, not by the model: every destructive tool routes its action
// through here, the assistant panel shows the exact action (with full paths)
// plus Confirm and Cancel buttons, a spoken "yes" or "no" resolves it too, and
// the question expires after 30 s. Any other input cancels it.
//
// The gate itself is deliberately dumb — one pending question, one timeout.
// The assistant worker owns presenting the panel (through its glue), routing
// button replies and spoken yes/no back in, and calling cancelAll() when the
// user does anything else.

/** One question: the exact action, and an optional warning line. */
export interface ConfirmRequest {
  /** The exact action, human-readable, with full paths. */
  action: string;
  /** Extra warning line (e.g. unsaved Text Editor changes at the target). */
  warning?: string;
}

export interface ConfirmGateOptions {
  /** Show the request in the assistant panel. */
  present: (request: ConfirmRequest) => void;
  /** Hide the panel (resolved, declined, expired, or superseded). */
  dismiss: () => void;
  /** How long a question stays open; defaults to 30 s (plan §4.3). */
  timeoutMs?: number;
}

export interface ConfirmGate {
  /** Ask and wait. Resolves true only on an explicit approval. */
  ask(request: ConfirmRequest): Promise<boolean>;
  /** The user approved (panel button or spoken "yes"). */
  approve(): void;
  /** The user declined (panel button or spoken "no"). */
  reject(): void;
  /** Any other input while a question is pending cancels it (plan §4.3). */
  cancelAll(): void;
  /** True while a question is pending. */
  pending(): boolean;
}

export const CONFIRM_TIMEOUT_MS = 30_000;

export function createConfirmGate(options: ConfirmGateOptions): ConfirmGate {
  const timeoutMs = options.timeoutMs ?? CONFIRM_TIMEOUT_MS;
  let resolveWait: ((approved: boolean) => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  function settle(approved: boolean): void {
    if (resolveWait === null) return;
    const resolve = resolveWait;
    resolveWait = null;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    options.dismiss();
    resolve(approved);
  }

  return {
    ask(request: ConfirmRequest): Promise<boolean> {
      // A new question supersedes a stale one: the old promise resolves as
      // declined (nothing was approved for it) and the panel shows the new one.
      settle(false);
      return new Promise<boolean>((resolve) => {
        resolveWait = resolve;
        options.present(request);
        timer = setTimeout(() => settle(false), timeoutMs);
      });
    },
    approve(): void {
      settle(true);
    },
    reject(): void {
      settle(false);
    },
    cancelAll(): void {
      settle(false);
    },
    pending(): boolean {
      return resolveWait !== null;
    },
  };
}
