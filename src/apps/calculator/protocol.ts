// Calculator wire protocol. The worker owns the arithmetic (it runs the
// pure evaluator in `eval.ts`); the glue owns the input line and the result
// display. The worker keeps no state between calls — every evaluate carries
// its expression.

/** Input pushed from the glue to the worker on the 'ui' topic. */
export type CalcInput =
  | { kind: 'evaluate'; source: string }
  | { kind: 'clear' };

/** Render payload posted from the worker to the glue. */
export interface CalcRender {
  kind: 'render';
  /** The formatted result of the last successful evaluation. */
  result?: string;
  /** Set when the expression could not be evaluated. */
  error?: string;
}