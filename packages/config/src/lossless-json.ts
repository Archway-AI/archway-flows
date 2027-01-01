const MAX_SAFE_INTEGER_DIGITS = '9007199254740991';

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isHexDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function scanJsonString(rawText: string, start: number): number {
  const len = rawText.length;
  let i = start + 1;
  while (i < len) {
    const code = rawText.charCodeAt(i);
    if (code === 0x22) {
      return i + 1;
    }
    if (code === 0x5c) {
      i += 1;
      if (i >= len) {
        throw new SyntaxError(`Unterminated escape sequence in JSON string at position ${i}`);
      }
      const esc = rawText.charCodeAt(i);
      if (
        esc === 0x22 ||
        esc === 0x5c ||
        esc === 0x2f ||
        esc === 0x62 ||
        esc === 0x66 ||
        esc === 0x6e ||
        esc === 0x72 ||
        esc === 0x74
      ) {
        i += 1;
        continue;
      }
      if (esc === 0x75) {
        if (
          i + 4 >= len ||
          !isHexDigit(rawText.charCodeAt(i + 1)) ||
          !isHexDigit(rawText.charCodeAt(i + 2)) ||
          !isHexDigit(rawText.charCodeAt(i + 3)) ||
          !isHexDigit(rawText.charCodeAt(i + 4))
        ) {
          throw new SyntaxError(`Invalid unicode escape sequence in JSON string at position ${i}`);
        }
        i += 5;
        continue;
      }
      throw new SyntaxError(`Invalid escape character in JSON string at position ${i}`);
    }
    if (code < 0x20) {
      throw new SyntaxError(`Unescaped control character 0x${code.toString(16)} in JSON string at position ${i}`);
    }
    i += 1;
  }
  throw new SyntaxError(`Unterminated JSON string starting at position ${start}`);
}

function scanJsonNumber(rawText: string, start: number): { readonly end: number; readonly isInteger: boolean } {
  const len = rawText.length;
  let i = start;
  if (rawText.charCodeAt(i) === 0x2d) {
    i += 1;
  }
  if (i >= len) {
    throw new SyntaxError(`Unexpected end of JSON number at position ${start}`);
  }
  const firstDigit = rawText.charCodeAt(i);
  if (firstDigit === 0x30) {
    i += 1;
    if (i < len && isAsciiDigit(rawText.charCodeAt(i))) {
      throw new SyntaxError(`Leading zeros are forbidden in RFC 8259 JSON numbers at position ${start}`);
    }
  } else if (firstDigit >= 0x31 && firstDigit <= 0x39) {
    i += 1;
    while (i < len && isAsciiDigit(rawText.charCodeAt(i))) {
      i += 1;
    }
  } else {
    throw new SyntaxError(`Invalid JSON number at position ${start}`);
  }

  let hasFractionOrExponent = false;
  if (i < len && rawText.charCodeAt(i) === 0x2e) {
    hasFractionOrExponent = true;
    i += 1;
    if (i >= len || !isAsciiDigit(rawText.charCodeAt(i))) {
      throw new SyntaxError(`Invalid JSON number fractional part at position ${i}`);
    }
    while (i < len && isAsciiDigit(rawText.charCodeAt(i))) {
      i += 1;
    }
  }

  if (i < len && (rawText.charCodeAt(i) === 0x65 || rawText.charCodeAt(i) === 0x45)) {
    hasFractionOrExponent = true;
    i += 1;
    if (i < len && (rawText.charCodeAt(i) === 0x2b || rawText.charCodeAt(i) === 0x2d)) {
      i += 1;
    }
    if (i >= len || !isAsciiDigit(rawText.charCodeAt(i))) {
      throw new SyntaxError(`Invalid JSON number exponent at position ${i}`);
    }
    while (i < len && isAsciiDigit(rawText.charCodeAt(i))) {
      i += 1;
    }
  }

  return { end: i, isInteger: !hasFractionOrExponent };
}

function isUnsafeJsonIntegerLiteral(rawText: string, start: number, end: number): boolean {
  const digitStart = rawText.charCodeAt(start) === 0x2d ? start + 1 : start;
  const digitLen = end - digitStart;
  if (digitLen < MAX_SAFE_INTEGER_DIGITS.length) return false;
  if (digitLen > MAX_SAFE_INTEGER_DIGITS.length) return true;
  return rawText.slice(digitStart, end) > MAX_SAFE_INTEGER_DIGITS;
}

/**
 * Strictly validates `rawText` against RFC 8259 JSON grammar and rewrites integer literals
 * outside JavaScript's IEEE-754 safe integer range (`Number.MIN_SAFE_INTEGER..Number.MAX_SAFE_INTEGER`)
 * as exact quoted JSON strings. Safe integers, floats, scientific notation, booleans, null,
 * object keys, whitespace, and escaped string literals are preserved verbatim.
 */
export function quoteUnsafeJsonIntegers(rawText: string): string {
  if (typeof rawText !== 'string') {
    throw new TypeError('Expected JSON input to be a string');
  }

  const len = rawText.length;
  const stack: Array<'object' | 'array'> = [];
  type ExpectState =
    | 'value'
    | 'array_first_or_end'
    | 'object_first_or_end'
    | 'object_key'
    | 'object_colon'
    | 'after_value';

  let expect: ExpectState = 'value';
  const parts: string[] = [];
  let lastCopyStart = 0;
  let i = 0;

  while (true) {
    while (i < len && isJsonWhitespace(rawText.charCodeAt(i))) {
      i += 1;
    }
    if (i >= len) {
      break;
    }

    const ch = rawText.charCodeAt(i);
    if (expect === 'after_value') {
      if (stack.length === 0) {
        throw new SyntaxError(`Unexpected trailing token in JSON at position ${i}`);
      }
      const container = stack[stack.length - 1];
      if (container === 'array') {
        if (ch === 0x2c) {
          i += 1;
          expect = 'value';
          continue;
        }
        if (ch === 0x5d) {
          i += 1;
          stack.pop();
          expect = 'after_value';
          continue;
        }
        throw new SyntaxError(`Expected ',' or ']' in JSON array at position ${i}`);
      }
      if (ch === 0x2c) {
        i += 1;
        expect = 'object_key';
        continue;
      }
      if (ch === 0x7d) {
        i += 1;
        stack.pop();
        expect = 'after_value';
        continue;
      }
      throw new SyntaxError(`Expected ',' or '}' in JSON object at position ${i}`);
    }

    if (expect === 'object_first_or_end') {
      if (ch === 0x7d) {
        i += 1;
        stack.pop();
        expect = 'after_value';
        continue;
      }
      if (ch === 0x22) {
        i = scanJsonString(rawText, i);
        expect = 'object_colon';
        continue;
      }
      throw new SyntaxError(`Expected property name string or '}' in JSON object at position ${i}`);
    }

    if (expect === 'object_key') {
      if (ch !== 0x22) {
        throw new SyntaxError(`Expected property name string in JSON object at position ${i}`);
      }
      i = scanJsonString(rawText, i);
      expect = 'object_colon';
      continue;
    }

    if (expect === 'object_colon') {
      if (ch !== 0x3a) {
        throw new SyntaxError(`Expected ':' after property name in JSON object at position ${i}`);
      }
      i += 1;
      expect = 'value';
      continue;
    }

    if (expect === 'array_first_or_end' && ch === 0x5d) {
      i += 1;
      stack.pop();
      expect = 'after_value';
      continue;
    }

    // expect === 'value' or 'array_first_or_end' (non-']')
    if (ch === 0x7b) {
      i += 1;
      stack.push('object');
      expect = 'object_first_or_end';
      continue;
    }
    if (ch === 0x5b) {
      i += 1;
      stack.push('array');
      expect = 'array_first_or_end';
      continue;
    }
    if (ch === 0x22) {
      i = scanJsonString(rawText, i);
      expect = 'after_value';
      continue;
    }
    if (ch === 0x2d || isAsciiDigit(ch)) {
      const numStart = i;
      const { end, isInteger } = scanJsonNumber(rawText, i);
      if (isInteger && isUnsafeJsonIntegerLiteral(rawText, numStart, end)) {
        parts.push(rawText.slice(lastCopyStart, numStart), '"', rawText.slice(numStart, end), '"');
        lastCopyStart = end;
      }
      i = end;
      expect = 'after_value';
      continue;
    }
    if (ch === 0x74 && rawText.startsWith('true', i)) {
      i += 4;
      expect = 'after_value';
      continue;
    }
    if (ch === 0x66 && rawText.startsWith('false', i)) {
      i += 5;
      expect = 'after_value';
      continue;
    }
    if (ch === 0x6e && rawText.startsWith('null', i)) {
      i += 4;
      expect = 'after_value';
      continue;
    }
    throw new SyntaxError(`Unexpected token in JSON at position ${i}`);
  }

  if (expect !== 'after_value' || stack.length !== 0) {
    throw new SyntaxError('Unexpected end of JSON input');
  }

  if (parts.length === 0) {
    return rawText;
  }
  parts.push(rawText.slice(lastCopyStart));
  return parts.join('');
}

/**
 * Parses RFC 8259 JSON while preserving integer literals outside JavaScript's safe integer range
 * (`Number.MIN_SAFE_INTEGER..Number.MAX_SAFE_INTEGER`) as exact strings instead of rounding them
 * to IEEE-754 doubles.
 */
export function parseJsonPreservingUnsafeIds(rawText: string): unknown {
  return JSON.parse(quoteUnsafeJsonIntegers(rawText));
}
