const MAX_EXPRESSION_CHARS = 120;

function normalizeWords(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[×✕]/g, '*')
    .replace(/[÷]/g, '/')
    .replace(/\bto\s+the\s+power\s+of\b/g, '^')
    .replace(/\braised\s+to\s+(?:the\s+)?\b/g, '^')
    .replace(/\bmultiplied\s+by\b/g, '*')
    .replace(/\bdivided\s+by\b/g, '/')
    .replace(/\bpercent\s+of\b/g, '% of')
    .replace(/\bpercent\b/g, '%')
    .replace(/\bplus\b/g, '+')
    .replace(/\bminus\b/g, '-')
    .replace(/\btimes\b/g, '*')
    .replace(/\bover\b/g, '/')
    .replace(/(\d)\s*[x]\s*(\d)/g, '$1*$2')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripQuestion(text) {
  let value = normalizeWords(text)
    .replace(/^(?:please\s+)?(?:can\s+you\s+)?(?:what(?:'s| is| are)?|whats|calculate|compute|how\s+much\s+is|solve|evaluate)\s+/i, '')
    .replace(/^[\s:=]+/, '')
    .replace(/[\s?.!]+$/, '')
    .trim();
  value = value.replace(/^the answer to\s+/i, '').replace(/\s+please$/i, '').trim();
  return value;
}

function formatNumber(value) {
  if (!Number.isFinite(value)) {
    return '';
  }
  const rounded = Math.round(value * 1e12) / 1e12;
  if (Object.is(rounded, -0)) {
    return '0';
  }
  return String(rounded);
}

function evaluateExpression(expression) {
  let index = 0;
  const source = expression;
  const skipSpaces = () => {
    while (index < source.length && /\s/.test(source[index])) {
      index += 1;
    }
  };
  const peek = () => {
    skipSpaces();
    return source[index] ?? '';
  };
  const parseNumber = () => {
    skipSpaces();
    const match = /^(?:\d+(?:\.\d*)?|\.\d+)/.exec(source.slice(index));
    if (!match) {
      throw new Error('Expected number.');
    }
    index += match[0].length;
    return Number(match[0]);
  };
  const parsePrimary = () => {
    skipSpaces();
    const char = source[index];
    if (char === '(') {
      index += 1;
      const value = parseAdditive();
      if (peek() !== ')') {
        throw new Error('Missing close parenthesis.');
      }
      index += 1;
      return value;
    }
    if (char === '+' || char === '-') {
      index += 1;
      const value = parsePrimary();
      return char === '-' ? -value : value;
    }
    return parseNumber();
  };
  const parsePower = () => {
    const base = parsePrimary();
    if (peek() === '^') {
      index += 1;
      const exponent = parsePower();
      return base ** exponent;
    }
    return base;
  };
  const parseMultiplicative = () => {
    let value = parsePower();
    for (;;) {
      const char = peek();
      if (char === '*' || char === '/') {
        index += 1;
        const right = parsePower();
        if (char === '/' && right === 0) {
          throw new Error('Division by zero.');
        }
        value = char === '*' ? value * right : value / right;
      } else {
        return value;
      }
    }
  };
  const parseAdditive = () => {
    let value = parseMultiplicative();
    for (;;) {
      const char = peek();
      if (char === '+' || char === '-') {
        index += 1;
        const right = parseMultiplicative();
        value = char === '+' ? value + right : value - right;
      } else {
        return value;
      }
    }
  };
  const result = parseAdditive();
  skipSpaces();
  if (index !== source.length) {
    throw new Error('Unexpected input.');
  }
  return result;
}

/**
 * Find a plain arithmetic question and solve it safely, without eval.
 * Returns { matched: false } for normal chat questions.
 */
export function parseArithmeticQuestion(text) {
  const original = String(text ?? '').trim();
  if (!original || original.length > 160) {
    return { matched: false };
  }
  let expression = stripQuestion(original);
  if (!expression || expression.length > MAX_EXPRESSION_CHARS) {
    return { matched: false };
  }
  // Word form "15 percent of 80".
  expression = expression.replace(
    /(\d+(?:\.\d+)?)\s*%\s*of\s*(\d+(?:\.\d+)?)/g,
    '($1/100*$2)',
  );
  // A trailing percent, such as "50 + 10%".
  expression = expression.replace(/(\d+(?:\.\d+)?)\s*%/g, '($1/100)');
  expression = expression.replace(/\s+/g, '');
  if (!/\d/.test(expression) || !/[+\-*/^]/.test(expression)) {
    return { matched: false };
  }
  if (!/^[0-9+\-*/^().]+$/.test(expression)) {
    return { matched: false };
  }
  // Reject unbalanced parentheses before parsing.
  let depth = 0;
  for (const char of expression) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (depth < 0) {
      return { matched: false };
    }
  }
  if (depth !== 0) {
    return { matched: false };
  }
  try {
    const value = evaluateExpression(expression);
    const formatted = formatNumber(value);
    if (!formatted) {
      return { matched: false };
    }
    return { matched: true, expression, value, reply: `The answer is ${formatted}.` };
  } catch {
    return { matched: false };
  }
}
