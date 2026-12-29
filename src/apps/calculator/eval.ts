// The calculator's expression evaluator: tokenize, shunting-yard to RPN,
// then a stack pass. Pure and deterministic — the worker only wraps it with
// display state, and the unit tests exercise it directly.
//
// Grammar: numbers (integers and decimals), + - * / % ^, parentheses and
// unary minus. Precedence: ^ (3, right-assoc) > * / % (2) > + - (1); unary
// minus binds tighter than everything. Exponentiation of a negative number
// like 2^-1 works because unary minus is its own highest-precedence token.

interface NumberToken {
  kind: 'number';
  value: number;
}
interface NegToken {
  kind: 'neg';
}
interface OpToken {
  kind: 'op';
  op: string;
}
interface ParenToken {
  kind: 'paren';
  close: boolean;
}

type Token = NumberToken | NegToken | OpToken | ParenToken;
type RpnItem = NumberToken | NegToken | OpToken;

const BINARY_PRECEDENCE: Record<string, number> = {
  '^': 3,
  '*': 2,
  '/': 2,
  '%': 2,
  '+': 1,
  '-': 1,
};

/** Split an expression into tokens; throws on characters that mean nothing. */
export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index] as string;
    if (char === ' ' || char === '\t') {
      index += 1;
      continue;
    }
    if (char === '(') {
      tokens.push({ kind: 'paren', close: false });
      index += 1;
      continue;
    }
    if (char === ')') {
      tokens.push({ kind: 'paren', close: true });
      index += 1;
      continue;
    }
    if ((char >= '0' && char <= '9') || char === '.') {
      // Exponent notation is accepted too: formatResult prints 1e+21 for
      // huge results, and the tokenizer must read that back so a result
      // can be reused as-is.
      const match = /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/i.exec(source.slice(index));
      if (match === null) throw new Error(`unexpected character "${char}"`);
      const text = match[0];
      const value = Number.parseFloat(text);
      if (!Number.isFinite(value)) throw new Error(`invalid number "${text}"`);
      tokens.push({ kind: 'number', value });
      index += text.length;
      continue;
    }
    if (char === '-' || char === '+') {
      const prev = tokens[tokens.length - 1];
      const unary =
        prev === undefined || prev.kind === 'op' || (prev.kind === 'paren' && !prev.close);
      if (char === '-' && unary) {
        tokens.push({ kind: 'neg' });
        index += 1;
        continue;
      }
      if (char === '+' && unary) {
        // Unary plus is the identity; just skip it.
        index += 1;
        continue;
      }
      tokens.push({ kind: 'op', op: char });
      index += 1;
      continue;
    }
    if (Object.hasOwn(BINARY_PRECEDENCE, char)) {
      tokens.push({ kind: 'op', op: char });
      index += 1;
      continue;
    }
    throw new Error(`unexpected character "${char}"`);
  }
  return tokens;
}

function toRpn(tokens: readonly Token[]): RpnItem[] {
  const out: RpnItem[] = [];
  const stack: Token[] = [];
  const asRpn = (token: Token): RpnItem => {
    if (token.kind === 'number' || token.kind === 'neg' || token.kind === 'op') return token;
    throw new Error('malformed expression');
  };
  for (const token of tokens) {
    switch (token.kind) {
      case 'number':
        out.push(token);
        break;
      case 'neg':
        // Unary minus: highest precedence, never popped by a binary operator.
        stack.push(token);
        break;
      case 'paren':
        if (!token.close) {
          stack.push(token);
        } else {
          let found = false;
          while (stack.length > 0) {
            const top = stack.pop() as Token;
            if (top.kind === 'paren' && !top.close) {
              found = true;
              break;
            }
            if (top.kind === 'neg' || top.kind === 'op') out.push(asRpn(top));
          }
          if (!found) throw new Error('mismatched parentheses');
        }
        break;
      case 'op': {
        const precedence = BINARY_PRECEDENCE[token.op] as number;
        while (stack.length > 0) {
          const top = stack[stack.length - 1] as Token;
          if (top.kind !== 'op' && top.kind !== 'neg') break;
          const topPrecedence = top.kind === 'neg' ? 4 : (BINARY_PRECEDENCE[top.op] as number);
          const pop =
            topPrecedence > precedence || (topPrecedence === precedence && token.op !== '^');
          if (!pop) break;
          stack.pop();
          out.push(asRpn(top));
        }
        stack.push(token);
        break;
      }
    }
  }
  while (stack.length > 0) {
    const top = stack.pop() as Token;
    if (top.kind === 'paren') throw new Error('mismatched parentheses');
    out.push(asRpn(top));
  }
  return out;
}

/**
 * Evaluate an expression string. Throws `Error` with a human-readable
 * message on anything the calculator should refuse (junk characters,
 * unbalanced parens, division by zero, dangling operators).
 */
export function evaluate(source: string): number {
  const rpn = toRpn(tokenize(source));
  if (rpn.length === 0) throw new Error('empty expression');
  const stack: number[] = [];
  for (const item of rpn) {
    switch (item.kind) {
      case 'number':
        stack.push(item.value);
        break;
      case 'neg': {
        if (stack.length < 1) throw new Error('malformed expression');
        stack.push(-(stack.pop() as number));
        break;
      }
      case 'op': {
        if (stack.length < 2) throw new Error('malformed expression');
        const right = stack.pop() as number;
        const left = stack.pop() as number;
        switch (item.op) {
          case '+':
            stack.push(left + right);
            break;
          case '-':
            stack.push(left - right);
            break;
          case '*':
            stack.push(left * right);
            break;
          case '/':
            if (right === 0) throw new Error('cannot divide by zero');
            stack.push(left / right);
            break;
          case '%':
            if (right === 0) throw new Error('cannot divide by zero');
            stack.push(left % right);
            break;
          case '^':
            stack.push(left ** right);
            break;
          default:
            throw new Error(`unsupported operator "${item.op}"`);
        }
        break;
      }
    }
  }
  if (stack.length !== 1) throw new Error('malformed expression');
  return stack[0] as number;
}

/**
 * Render a result for the display: 12 significant digits, so float noise is
 * trimmed (0.1 + 0.2 shows 0.3) but tiny values like 1e-10 survive instead
 * of rounding to 0. Huge values print in exponent notation (1e+21), which
 * the tokenizer accepts back.
 */
export function formatResult(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  return String(Number(value.toPrecision(12)));
}
