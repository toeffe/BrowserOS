import { describe, it, expect } from 'vitest';
import { evaluate, formatResult, tokenize } from './eval';

describe('tokenize', () => {
  it('splits numbers, operators and parens', () => {
    const tokens = tokenize('12+3.5*(4-2)');
    expect(tokens.map((token) => token.kind)).toEqual([
      'number', 'op', 'number', 'op', 'paren', 'number', 'op', 'number', 'paren',
    ]);
  });

  it('marks a leading or post-operator minus as unary', () => {
    const tokens = tokenize('-2+3');
    expect(tokens[0]?.kind).toBe('neg');
    expect(tokens[1]?.kind).toBe('number');
  });

  it('rejects characters that mean nothing', () => {
    expect(() => tokenize('2$3')).toThrow('unexpected character');
  });

  it('reads exponent notation so formatted results can be reused', () => {
    expect(tokenize('1e+21').map((token) => token.kind)).toEqual(['number']);
    expect(evaluate('1e+21')).toBe(1e21);
    expect(evaluate('1e21/1e20')).toBe(10);
    expect(evaluate('2e-3+1')).toBeCloseTo(1.002);
  });
});

describe('evaluate', () => {
  it('does arithmetic with the right precedence', () => {
    expect(evaluate('2+3*4')).toBe(14);
    expect(evaluate('10-6/2')).toBe(7);
  });

  it('honours parentheses', () => {
    expect(evaluate('(2+3)*4')).toBe(20);
    expect(evaluate('((1+2)*(3+4))')).toBe(21);
  });

  it('supports unary minus', () => {
    expect(evaluate('-3+1')).toBe(-2);
    expect(evaluate('2*-3')).toBe(-6);
    expect(evaluate('-(2+3)')).toBe(-5);
  });

  it('treats ^ as right-associative and allows negative exponents', () => {
    expect(evaluate('2^3^2')).toBe(512); // 2^(3^2)
    expect(evaluate('2^-1')).toBe(0.5);
  });

  it('supports modulo and decimals', () => {
    expect(evaluate('7%3')).toBe(1);
    expect(evaluate('0.1+0.2')).toBeCloseTo(0.3);
    expect(evaluate('.5*4')).toBe(2);
  });

  it('refuses division by zero', () => {
    expect(() => evaluate('1/0')).toThrow('cannot divide by zero');
    expect(() => evaluate('5%0')).toThrow('cannot divide by zero');
  });

  it('refuses malformed input', () => {
    expect(() => evaluate('')).toThrow('empty expression');
    expect(() => evaluate('(2+3')).toThrow('mismatched parentheses');
    expect(() => evaluate('2+)')).toThrow('mismatched parentheses');
    expect(() => evaluate('2+')).toThrow('malformed expression');
    expect(() => evaluate('*3')).toThrow('malformed expression');
  });

  it('allows whitespace', () => {
    expect(evaluate(' 2 + 3 * 4 ')).toBe(14);
  });
});

describe('formatResult', () => {
  it('trims float noise to 12 significant digits', () => {
    expect(formatResult(0.1 + 0.2)).toBe('0.3');
    expect(formatResult(14)).toBe('14');
    // 12 significant digits (was 9 decimals before the apps refresh).
    expect(formatResult(1 / 3)).toBe('0.333333333333');
  });

  it('keeps tiny and huge values in exponent notation', () => {
    expect(formatResult(1e-10)).toBe('1e-10');
    expect(formatResult(1e21)).toBe('1e+21');
  });

  it('passes through non-finite values', () => {
    expect(formatResult(Number.POSITIVE_INFINITY)).toBe('Infinity');
  });
});
