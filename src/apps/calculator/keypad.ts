export interface Pad { expr: string; entry: string; fresh: boolean; error?: string }
export const initialPad: Pad = { expr: '', entry: '0', fresh: true };

export type Key =
  | { t: 'digit'; v: string }
  | { t: 'op'; v: '+' | '-' | '*' | '/' }
  | { t: 'dot' | 'neg' | 'back' | 'ce' | 'c' | 'square' | 'sqrt' | 'inv' | 'percent' };

export function press(p: Pad, k: Key, evaluate: (s: string) => number): Pad {
  if (p.error) p = initialPad;
  const set = (n: number): Pad =>
    Number.isFinite(n)
      ? { ...p, entry: String(Number(n.toPrecision(12))), fresh: false }
      : { ...initialPad, error: 'Invalid input' };
  const x = Number(p.entry);

  switch (k.t) {
    case 'digit':
      return { ...p, fresh: false, entry: p.fresh || p.entry === '0' ? k.v : p.entry + k.v };
    case 'dot':
      if (p.fresh) return { ...p, entry: '0.', fresh: false };
      return p.entry.includes('.') ? p : { ...p, entry: p.entry + '.' };
    case 'op':
      // A second operator in a row replaces the first.
      if (p.fresh && p.expr) return { ...p, expr: p.expr.slice(0, -1) + k.v };
      return { expr: `${p.expr}${p.entry}${k.v}`, entry: p.entry, fresh: true };
    case 'neg':
      return set(-x);
    case 'square':
      return set(x * x);
    case 'sqrt':
      return set(Math.sqrt(x));
    case 'inv':
      return set(1 / x);
    case 'percent': {
      const op = p.expr.slice(-1);
      if (op === '*' || op === '/') return set(x / 100);
      if (op === '+' || op === '-') return set((evaluate(p.expr.slice(0, -1)) * x) / 100);
      return set(0);
    }
    case 'back': {
      if (p.fresh) return p;
      const entry = p.entry.slice(0, -1);
      return { ...p, entry: entry === '' || entry === '-' ? '0' : entry };
    }
    case 'ce':
      return { ...p, entry: '0', fresh: true };
    case 'c':
      return initialPad;
  }
}
