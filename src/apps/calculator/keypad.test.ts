import { describe, it, expect } from 'vitest';
import { initialPad, press, type Pad } from './keypad';
import { evaluate } from './eval';

/** The percent key needs a real evaluator for the +/- cases. */
const ev = (s: string): number => evaluate(s);

/** A pad mid-entry: some typed digits, not fresh. */
function typed(entry: string, expr = ''): Pad {
  return { ...initialPad, expr, entry, fresh: false };
}

describe('press', () => {
  it('types digits and replaces the leading zero', () => {
    let pad = press(initialPad, { t: 'digit', v: '7' }, ev);
    expect(pad).toMatchObject({ entry: '7', fresh: false });
    pad = press(pad, { t: 'digit', v: '0' }, ev);
    pad = press(pad, { t: 'digit', v: '8' }, ev);
    expect(pad.entry).toBe('708');
  });

  it('replaces the entry once a value is fresh (after = or an operator)', () => {
    const fresh: Pad = { ...initialPad, entry: '42', fresh: true };
    expect(press(fresh, { t: 'digit', v: '9' }, ev).entry).toBe('9');
  });

  it('adds one dot, and starts a fresh entry with "0."', () => {
    expect(press(initialPad, { t: 'dot' }, ev).entry).toBe('0.');
    const one = press(initialPad, { t: 'digit', v: '1' }, ev);
    const dotted = press(one, { t: 'dot' }, ev);
    expect(dotted.entry).toBe('1.');
    // A second dot is refused while the entry already has one.
    expect(press(dotted, { t: 'dot' }, ev).entry).toBe('1.');
  });

  it('builds the expression and lets a doubled operator replace itself', () => {
    let pad = press(initialPad, { t: 'digit', v: '2' }, ev);
    pad = press(pad, { t: 'op', v: '+' }, ev);
    expect(pad.expr).toBe('2+');
    expect(pad.fresh).toBe(true);
    // Second operator in a row replaces the first.
    pad = press(pad, { t: 'op', v: '-' }, ev);
    expect(pad.expr).toBe('2-');
    pad = press(pad, { t: 'digit', v: '5' }, ev);
    expect(pad).toMatchObject({ expr: '2-', entry: '5', fresh: false });
  });

  it('applies the unary functions to the entry', () => {
    expect(press(typed('9'), { t: 'square' }, ev).entry).toBe('81');
    expect(press(typed('9'), { t: 'sqrt' }, ev).entry).toBe('3');
    expect(press(typed('4'), { t: 'inv' }, ev).entry).toBe('0.25');
    expect(press(typed('5'), { t: 'neg' }, ev).entry).toBe('-5');
    expect(press(typed('-5'), { t: 'neg' }, ev).entry).toBe('5');
  });

  it('rounds unary results to 12 significant digits', () => {
    expect(press(typed('3'), { t: 'inv' }, ev).entry).toBe('0.333333333333');
  });

  it('refuses sqrt of a negative, and the next key recovers', () => {
    const bad = press(typed('-1'), { t: 'sqrt' }, ev);
    expect(bad.error).toBe('Invalid input');
    // Any key press first resets the error state.
    expect(press(bad, { t: 'digit', v: '5' }, ev)).toEqual({ ...initialPad, entry: '5', fresh: false });
  });

  it('percent after + scales off the left side (200+10% -> 20, = 220)', () => {
    let pad = typed('', '');
    for (const d of ['2', '0', '0']) pad = press(pad, { t: 'digit', v: d }, ev);
    pad = press(pad, { t: 'op', v: '+' }, ev);
    for (const d of ['1', '0']) pad = press(pad, { t: 'digit', v: d }, ev);
    pad = press(pad, { t: 'percent' }, ev);
    expect(pad.entry).toBe('20');
    expect(evaluate(pad.expr + pad.entry)).toBe(220);
  });

  it('percent after * just divides by 100 (200*10% -> 0.1, = 20)', () => {
    let pad = press(typed('200', ''), { t: 'op', v: '*' }, ev);
    pad = press(pad, { t: 'digit', v: '1' }, ev);
    pad = press(pad, { t: 'digit', v: '0' }, ev);
    pad = press(pad, { t: 'percent' }, ev);
    expect(pad.entry).toBe('0.1');
    expect(evaluate(pad.expr + pad.entry)).toBe(20);
  });

  it('percent with no operator zeroes the entry', () => {
    expect(press(typed('50'), { t: 'percent' }, ev).entry).toBe('0');
  });

  it('backspace trims the entry but never past zero', () => {
    expect(press(typed('123'), { t: 'back' }, ev).entry).toBe('12');
    expect(press(typed('5'), { t: 'back' }, ev).entry).toBe('0');
    expect(press(typed('-5'), { t: 'back' }, ev).entry).toBe('0');
    // On a fresh pad backspace is a no-op.
    expect(press(initialPad, { t: 'back' }, ev).entry).toBe('0');
  });

  it('CE clears the entry but keeps the expression; C resets everything', () => {
    const ce = press(typed('10', '200+'), { t: 'ce' }, ev);
    expect(ce).toMatchObject({ expr: '200+', entry: '0', fresh: true });
    expect(press(typed('4', '2+2'), { t: 'c' }, ev)).toEqual(initialPad);
  });

  it('keeps operator precedence end to end (2+3*4 = 14)', () => {
    // Simulate the keypad stream for "2+3*4" then evaluate the source the
    // glue would send on "=".
    let pad = press(initialPad, { t: 'digit', v: '2' }, ev);
    pad = press(pad, { t: 'op', v: '+' }, ev);
    pad = press(pad, { t: 'digit', v: '3' }, ev);
    pad = press(pad, { t: 'op', v: '*' }, ev);
    pad = press(pad, { t: 'digit', v: '4' }, ev);
    expect(evaluate(pad.expr + pad.entry)).toBe(14);
  });
});
