import { P2pContractError, type P2pContractErrorCode } from "./errors.js";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export interface StrictJsonOptions {
  readonly maxDepth?: number;
  readonly maxChars?: number;
  readonly maxStringLength?: number;
  readonly maxObjectFields?: number;
  readonly maxArrayItems?: number;
}

interface ResolvedStrictJsonOptions {
  readonly maxDepth: number;
  readonly maxChars: number;
  readonly maxStringLength: number;
  readonly maxObjectFields: number;
  readonly maxArrayItems: number;
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = Object.freeze({
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
});

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return resolved;
}

function resolveOptions(options: StrictJsonOptions): ResolvedStrictJsonOptions {
  return {
    maxDepth: positiveInteger(options.maxDepth, 12, "maxDepth"),
    maxChars: positiveInteger(options.maxChars, 65_536, "maxChars"),
    maxStringLength: positiveInteger(options.maxStringLength, 32_768, "maxStringLength"),
    maxObjectFields: positiveInteger(options.maxObjectFields, 128, "maxObjectFields"),
    maxArrayItems: positiveInteger(options.maxArrayItems, 128, "maxArrayItems"),
  };
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function hexValue(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  return -1;
}

class StrictJsonParser {
  readonly #text: string;
  readonly #options: ResolvedStrictJsonOptions;
  #index = 0;

  constructor(text: string, options: ResolvedStrictJsonOptions) {
    this.#text = text;
    this.#options = options;
  }

  parse(): JsonValue {
    this.#skipWhitespace();
    if (this.#index >= this.#text.length) {
      this.#fail("unexpected_end", "JSON input is empty");
    }
    const value = this.#parseValue(0);
    this.#skipWhitespace();
    if (this.#index !== this.#text.length) {
      this.#fail("unexpected_token", "Trailing data after JSON value");
    }
    return value;
  }

  #parseValue(depth: number): JsonValue {
    if (depth > this.#options.maxDepth) this.#fail("nesting_too_deep", "JSON nesting is too deep");
    this.#skipWhitespace();
    const code = this.#peek();
    if (Number.isNaN(code)) this.#fail("unexpected_end", "Unexpected end of JSON");
    if (code === 0x7b) return this.#parseObject(depth);
    if (code === 0x5b) return this.#parseArray(depth);
    if (code === 0x22) return this.#parseString();
    if (code === 0x74) return this.#parseLiteral("true", true);
    if (code === 0x66) return this.#parseLiteral("false", false);
    if (code === 0x6e) return this.#parseLiteral("null", null);
    if (code === 0x2d || isDigit(code)) return this.#parseNumber();
    this.#fail("unexpected_token", "Expected a JSON value");
  }

  #parseObject(depth: number): { [key: string]: JsonValue } {
    this.#index += 1;
    this.#skipWhitespace();
    const result: { [key: string]: JsonValue } = {};
    const seen = new Set<string>();
    if (this.#peek() === 0x7d) {
      this.#index += 1;
      return result;
    }

    while (true) {
      this.#skipWhitespace();
      if (this.#peek() !== 0x22) this.#fail("unexpected_token", "Object keys must be strings");
      const keyOffset = this.#index;
      const key = this.#parseString();
      if (seen.has(key)) this.#fail("duplicate_key", `Duplicate JSON key '${key}'`, keyOffset);
      seen.add(key);
      if (seen.size > this.#options.maxObjectFields) {
        this.#fail("out_of_range", "JSON object exceeds the field limit");
      }
      this.#skipWhitespace();
      this.#expect(0x3a, "Expected ':' after object key");
      const value = this.#parseValue(depth + 1);
      Object.defineProperty(result, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      this.#skipWhitespace();
      const separator = this.#peek();
      if (separator === 0x7d) {
        this.#index += 1;
        return result;
      }
      this.#expect(0x2c, "Expected ',' or '}' in object");
      this.#skipWhitespace();
      if (this.#peek() === 0x7d) this.#fail("unexpected_token", "Trailing comma in object");
    }
  }

  #parseArray(depth: number): JsonValue[] {
    this.#index += 1;
    this.#skipWhitespace();
    const result: JsonValue[] = [];
    if (this.#peek() === 0x5d) {
      this.#index += 1;
      return result;
    }
    while (true) {
      result.push(this.#parseValue(depth + 1));
      if (result.length > this.#options.maxArrayItems) {
        this.#fail("out_of_range", "JSON array exceeds the item limit");
      }
      this.#skipWhitespace();
      const separator = this.#peek();
      if (separator === 0x5d) {
        this.#index += 1;
        return result;
      }
      this.#expect(0x2c, "Expected ',' or ']' in array");
      this.#skipWhitespace();
      if (this.#peek() === 0x5d) this.#fail("unexpected_token", "Trailing comma in array");
    }
  }

  #parseString(): string {
    this.#expect(0x22, "Expected string");
    let output = "";
    let length = 0;
    const append = (value: string): void => {
      length += value.length;
      if (length > this.#options.maxStringLength) {
        this.#fail("string_too_long", "JSON string exceeds the length limit");
      }
      output += value;
    };

    while (this.#index < this.#text.length) {
      const code = this.#text.charCodeAt(this.#index);
      if (code === 0x22) {
        this.#index += 1;
        return output;
      }
      if (code === 0x5c) {
        this.#index += 1;
        if (this.#index >= this.#text.length) {
          this.#fail("unexpected_end", "Unterminated escape sequence");
        }
        const escaped = this.#text.charAt(this.#index);
        if (escaped === "u") {
          this.#index += 1;
          append(this.#parseUnicodeEscape());
          continue;
        }
        const replacement = SIMPLE_ESCAPES[escaped];
        if (replacement === undefined) this.#fail("invalid_escape", "Invalid JSON escape");
        this.#index += 1;
        append(replacement);
        continue;
      }
      if (code < 0x20) this.#fail("invalid_control_character", "Raw control character in string");
      if (code >= 0xd800 && code <= 0xdbff) {
        const low = this.#text.charCodeAt(this.#index + 1);
        if (!(low >= 0xdc00 && low <= 0xdfff)) {
          this.#fail("invalid_unicode_scalar", "Lone high surrogate");
        }
        append(this.#text.slice(this.#index, this.#index + 2));
        this.#index += 2;
        continue;
      }
      if (code >= 0xdc00 && code <= 0xdfff) {
        this.#fail("invalid_unicode_scalar", "Lone low surrogate");
      }
      append(this.#text.charAt(this.#index));
      this.#index += 1;
    }
    this.#fail("unexpected_end", "Unterminated string");
  }

  #parseUnicodeEscape(): string {
    const first = this.#parseHex4();
    if (first >= 0xd800 && first <= 0xdbff) {
      if (this.#text.charAt(this.#index) !== "\\" || this.#text.charAt(this.#index + 1) !== "u") {
        this.#fail("invalid_unicode_scalar", "Escaped high surrogate must be followed by a low surrogate");
      }
      this.#index += 2;
      const second = this.#parseHex4();
      if (!(second >= 0xdc00 && second <= 0xdfff)) {
        this.#fail("invalid_unicode_scalar", "Invalid low surrogate");
      }
      return String.fromCharCode(first, second);
    }
    if (first >= 0xdc00 && first <= 0xdfff) {
      this.#fail("invalid_unicode_scalar", "Lone escaped low surrogate");
    }
    return String.fromCharCode(first);
  }

  #parseHex4(): number {
    let result = 0;
    for (let offset = 0; offset < 4; offset += 1) {
      const value = hexValue(this.#text.charCodeAt(this.#index + offset));
      if (value < 0) this.#fail("invalid_escape", "Invalid \\u escape");
      result = result * 16 + value;
    }
    this.#index += 4;
    return result;
  }

  #parseLiteral<T extends boolean | null>(literal: string, value: T): T {
    if (this.#text.slice(this.#index, this.#index + literal.length) !== literal) {
      this.#fail("unexpected_token", `Expected ${literal}`);
    }
    this.#index += literal.length;
    return value;
  }

  #parseNumber(): number {
    const start = this.#index;
    if (this.#peek() === 0x2d) this.#index += 1;
    const first = this.#peek();
    if (first === 0x30) {
      this.#index += 1;
      if (isDigit(this.#peek())) this.#fail("invalid_number", "Leading zero in number");
    } else if (first >= 0x31 && first <= 0x39) {
      this.#index += 1;
      while (isDigit(this.#peek())) this.#index += 1;
    } else {
      this.#fail("invalid_number", "Invalid number");
    }
    if (this.#peek() === 0x2e) {
      this.#index += 1;
      if (!isDigit(this.#peek())) this.#fail("invalid_number", "Fraction requires digits");
      while (isDigit(this.#peek())) this.#index += 1;
    }
    const exponent = this.#peek();
    if (exponent === 0x65 || exponent === 0x45) {
      this.#index += 1;
      if (this.#peek() === 0x2b || this.#peek() === 0x2d) this.#index += 1;
      if (!isDigit(this.#peek())) this.#fail("invalid_number", "Exponent requires digits");
      while (isDigit(this.#peek())) this.#index += 1;
    }
    const value = Number(this.#text.slice(start, this.#index));
    if (!Number.isFinite(value)) this.#fail("number_out_of_range", "Number is out of range");
    return value;
  }

  #skipWhitespace(): void {
    while (this.#index < this.#text.length) {
      const code = this.#text.charCodeAt(this.#index);
      if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return;
      this.#index += 1;
    }
  }

  #peek(): number {
    if (this.#index >= this.#text.length) return Number.NaN;
    return this.#text.charCodeAt(this.#index);
  }

  #expect(expected: number, message: string): void {
    if (this.#peek() !== expected) this.#fail("unexpected_token", message);
    this.#index += 1;
  }

  #fail(code: P2pContractErrorCode, message: string, offset = this.#index): never {
    throw new P2pContractError(code, `${message} at offset ${offset}`, `$@${offset}`);
  }
}

export function parseStrictJson(input: string, options: StrictJsonOptions = {}): JsonValue {
  if (typeof input !== "string") {
    throw new P2pContractError("input_not_string", "Strict JSON input must be a string");
  }
  if (input.charCodeAt(0) === 0xfeff) {
    throw new P2pContractError("unexpected_bom", "UTF-8 BOM is not allowed");
  }
  const resolved = resolveOptions(options);
  if (input.length > resolved.maxChars) {
    throw new P2pContractError("input_too_large", "JSON input exceeds the character limit");
  }
  return new StrictJsonParser(input, resolved).parse();
}
