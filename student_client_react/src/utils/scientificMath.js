/**
 * scientificMath.js
 *
 * 100% Offline, eval-free recursive-descent scientific expression evaluator.
 * Supports standard arithmetic precedence, parentheses, unary +/-, powers (^),
 * factorials (!), percentages (%), constants (π, e, Ans), trig/inverse trig
 * in DEG or RAD mode, logs (log10, ln), and roots (sqrt, cbrt).
 */

const FUNCTIONS = {
  sin: (x, angleMode) => {
    const rad = angleMode === 'DEG' ? (x * Math.PI) / 180 : x;
    const val = Math.sin(rad);
    return Math.abs(val) < 1e-12 ? 0 : val;
  },
  cos: (x, angleMode) => {
    const rad = angleMode === 'DEG' ? (x * Math.PI) / 180 : x;
    const val = Math.cos(rad);
    return Math.abs(val) < 1e-12 ? 0 : val;
  },
  tan: (x, angleMode) => {
    const rad = angleMode === 'DEG' ? (x * Math.PI) / 180 : x;
    const cosVal = Math.cos(rad);
    if (Math.abs(cosVal) < 1e-12) {
      throw new Error('Undefined tan value');
    }
    const val = Math.tan(rad);
    return Math.abs(val) < 1e-12 ? 0 : val;
  },
  asin: (x, angleMode) => {
    if (x < -1 || x > 1) throw new Error('Domain error');
    const val = Math.asin(x);
    return angleMode === 'DEG' ? (val * 180) / Math.PI : val;
  },
  acos: (x, angleMode) => {
    if (x < -1 || x > 1) throw new Error('Domain error');
    const val = Math.acos(x);
    return angleMode === 'DEG' ? (val * 180) / Math.PI : val;
  },
  atan: (x, angleMode) => {
    const val = Math.atan(x);
    return angleMode === 'DEG' ? (val * 180) / Math.PI : val;
  },
  sinh: (x) => Math.sinh(x),
  cosh: (x) => Math.cosh(x),
  tanh: (x) => Math.tanh(x),
  log: (x) => {
    if (x <= 0) throw new Error('Domain error');
    return Math.log10(x);
  },
  ln: (x) => {
    if (x <= 0) throw new Error('Domain error');
    return Math.log(x);
  },
  sqrt: (x) => {
    if (x < 0) throw new Error('Domain error');
    return Math.sqrt(x);
  },
  cbrt: (x) => Math.cbrt(x),
  abs: (x) => Math.abs(x),
  exp: (x) => Math.exp(x),
  pow10: (x) => Math.pow(10, x),
};

function factorial(n) {
  if (!Number.isFinite(n) || n < 0 || Math.floor(n) !== n) {
    throw new Error('Factorial requires non-negative integer');
  }
  if (n > 170) throw new Error('Overflow');
  let res = 1;
  for (let i = 2; i <= n; i += 1) {
    res *= i;
  }
  return res;
}

function tokenize(rawInput, ans = 0) {
  const input = String(rawInput || '')
    .replace(/×/g, '*')
    .replace(/÷/g, '/')
    .replace(/−/g, '-')
    .replace(/√/g, 'sqrt')
    .replace(/∛/g, 'cbrt')
    .replace(/π/g, 'pi');

  const tokens = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i];

    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // Numbers including scientific notation (e.g. 1.2e-4)
    if (/[0-9.]/.test(ch)) {
      let numStr = '';
      let hasDot = false;
      while (i < input.length && (/[0-9]/.test(input[i]) || (input[i] === '.' && !hasDot))) {
        if (input[i] === '.') hasDot = true;
        numStr += input[i];
        i += 1;
      }
      if (i < input.length && (input[i] === 'e' || input[i] === 'E')) {
        const nextChar = input[i + 1];
        const afterNext = input[i + 2];
        if (/[0-9]/.test(nextChar) || ((nextChar === '+' || nextChar === '-') && /[0-9]/.test(afterNext))) {
          numStr += input[i];
          i += 1;
          if (input[i] === '+' || input[i] === '-') {
            numStr += input[i];
            i += 1;
          }
          while (i < input.length && /[0-9]/.test(input[i])) {
            numStr += input[i];
            i += 1;
          }
        }
      }
      const value = Number(numStr);
      if (Number.isNaN(value)) throw new Error('Invalid number');
      tokens.push({ type: 'number', value });
      continue;
    }

    // Identifiers (functions & constants)
    if (/[a-zA-Z]/.test(ch)) {
      let ident = '';
      while (i < input.length && /[a-zA-Z0-9_]/.test(input[i])) {
        ident += input[i];
        i += 1;
      }
      const lower = ident.toLowerCase();
      if (lower === 'pi') {
        tokens.push({ type: 'number', value: Math.PI });
      } else if (lower === 'e') {
        tokens.push({ type: 'number', value: Math.E });
      } else if (lower === 'ans') {
        tokens.push({ type: 'number', value: Number(ans) || 0 });
      } else if (Object.prototype.hasOwnProperty.call(FUNCTIONS, lower)) {
        tokens.push({ type: 'func', value: lower });
      } else {
        throw new Error(`Unknown symbol: ${ident}`);
      }
      continue;
    }

    if ('+-*/^%()!'.includes(ch)) {
      if (ch === '(') tokens.push({ type: 'lparen', value: ch });
      else if (ch === ')') tokens.push({ type: 'rparen', value: ch });
      else if (ch === '!') tokens.push({ type: 'postfix', value: ch });
      else tokens.push({ type: 'op', value: ch });
      i += 1;
      continue;
    }

    throw new Error(`Unexpected character: ${ch}`);
  }

  // Insert implicit multiplication tokens where mathematically standard:
  // e.g. 2pi, 2(3+4), (2)(3), 2sin(30), )sin(30)
  const expanded = [];
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const curr = tokens[idx];
    const prev = expanded[expanded.length - 1];
    if (prev) {
      const prevEndsValue = prev.type === 'number' || prev.type === 'rparen' || prev.type === 'postfix';
      const currStartsValue = curr.type === 'number' || curr.type === 'lparen' || curr.type === 'func';
      if (prevEndsValue && currStartsValue) {
        expanded.push({ type: 'op', value: '*' });
      }
    }
    expanded.push(curr);
  }

  return expanded;
}

export function formatCalculatorResult(value) {
  if (!Number.isFinite(value)) throw new Error('Math Error');
  if (Object.is(value, -0) || Math.abs(value) < 1e-14) return '0';
  const rounded = Number(value.toPrecision(12));
  if (Math.abs(rounded) >= 1e12 || (Math.abs(rounded) > 0 && Math.abs(rounded) < 1e-9)) {
    return rounded.toExponential(6).replace(/\.?0+e/, 'e');
  }
  return String(rounded);
}

export function evaluateScientificExpression(rawExpression, { angleMode = 'DEG', ans = 0 } = {}) {
  const tokens = tokenize(rawExpression, ans);
  if (tokens.length === 0) return '0';

  let pos = 0;
  const peek = () => tokens[pos] || null;
  const consume = () => {
    const tok = tokens[pos];
    pos += 1;
    return tok;
  };

  function parseExpression() {
    let left = parseTerm();
    while (peek() && peek().type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = consume().value;
      const right = parseTerm();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }

  function parseTerm() {
    let left = parseUnary();
    while (peek() && peek().type === 'op' && (peek().value === '*' || peek().value === '/' || peek().value === '%')) {
      const op = consume().value;
      const right = parseUnary();
      if (op === '*') left *= right;
      else if (op === '/') {
        if (right === 0) throw new Error('Divide by zero');
        left /= right;
      } else {
        if (right === 0) throw new Error('Divide by zero');
        left %= right;
      }
    }
    return left;
  }

  function parseUnary() {
    if (peek() && peek().type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = consume().value;
      const val = parseUnary();
      return op === '-' ? -val : val;
    }
    return parsePower();
  }

  function parsePower() {
    const base = parsePostfix();
    if (peek() && peek().type === 'op' && peek().value === '^') {
      consume();
      const exp = parseUnary();
      const res = Math.pow(base, exp);
      if (!Number.isFinite(res)) throw new Error('Math Error');
      return res;
    }
    return base;
  }

  function parsePostfix() {
    let val = parsePrimary();
    while (peek() && peek().type === 'postfix' && peek().value === '!') {
      consume();
      val = factorial(val);
    }
    return val;
  }

  function parsePrimary() {
    const tok = peek();
    if (!tok) throw new Error('Syntax Error');

    if (tok.type === 'number') {
      consume();
      return tok.value;
    }

    if (tok.type === 'func') {
      const fnName = consume().value;
      let arg;
      if (peek() && peek().type === 'lparen') {
        consume();
        arg = parseExpression();
        if (!peek() || peek().type !== 'rparen') {
          throw new Error('Missing closing parenthesis');
        }
        consume();
      } else {
        arg = parseUnary();
      }
      return FUNCTIONS[fnName](arg, angleMode);
    }

    if (tok.type === 'lparen') {
      consume();
      const inner = parseExpression();
      if (!peek() || peek().type !== 'rparen') {
        throw new Error('Missing closing parenthesis');
      }
      consume();
      return inner;
    }

    throw new Error('Syntax Error');
  }

  const result = parseExpression();
  if (pos < tokens.length) {
    throw new Error('Syntax Error');
  }
  return formatCalculatorResult(result);
}
