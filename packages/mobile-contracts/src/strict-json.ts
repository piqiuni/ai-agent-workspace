import {
  DEFAULT_MAX_JSON_DEPTH,
  DEFAULT_MAX_JSON_STRING_LENGTH,
  DEFAULT_PROTOCOL_LIMITS,
} from "./limits.js";
import type { JsonObject, JsonValue } from "./protocol.js";

export type StrictJsonErrorCode =
  | "input_not_string"
  | "input_too_large"
  | "unexpected_bom"
  | "unexpected_end"
  | "unexpected_token"
  | "invalid_string"
  | "invalid_escape"
  | "invalid_unicode_scalar"
  | "invalid_control_character"
  | "duplicate_key"
  | "string_too_long"
  | "invalid_number"
  | "number_out_of_range"
  | "nesting_too_deep";

export class StrictJsonParseError extends Error {
  readonly code: StrictJsonErrorCode;
  readonly offset: number;

  constructor(code: StrictJsonErrorCode, offset: number, message?: string) {
    super(message ?? `${code} at offset ${offset}`);
    this.name = "StrictJsonParseError";
    this.code = code;
    this.offset = offset;
  }
}

export interface StrictJsonOptions {
  readonly maxDepth?: number;
  readonly maxChars?: number;
  readonly maxStringLength?: number;
}

interface ResolvedOptions {
  readonly maxDepth: number;
  readonly maxChars: number;
  readonly maxStringLength: number;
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

function resolvePositiveInteger(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return resolved;
}

function resolveOptions(options: StrictJsonOptions): ResolvedOptions {
  return {
    maxDepth: resolvePositiveInteger(
      options.maxDepth,
      DEFAULT_MAX_JSON_DEPTH,
      "maxDepth",
    ),
    maxChars: resolvePositiveInteger(
      options.maxChars,
      DEFAULT_PROTOCOL_LIMITS.maxSnapshotPageBytes,
      "maxChars",
    ),
    maxStringLength: resolvePositiveInteger(
      options.maxStringLength,
      DEFAULT_MAX_JSON_STRING_LENGTH,
      "maxStringLength",
    ),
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
  readonly #options: ResolvedOptions;
  #index = 0;

  constructor(text: string, options: ResolvedOptions) {
    this.#text = text;
    this.#options = options;
  }

  parse(): JsonValue {
    this.#skipWhitespace();
    if (this.#index >= this.#text.length) {
      this.#fail("unexpected_end", this.#index, "JSON input is empty");
    }
    const value = this.#parseValue(0);
    this.#skipWhitespace();
    if (this.#index !== this.#text.length) {
      this.#fail("unexpected_token", this.#index, "Trailing data after JSON value");
    }
    return value;
  }

  #parseValue(depth: number): JsonValue {
    if (depth > this.#options.maxDepth) {
      this.#fail("nesting_too_deep", this.#index);
    }
    this.#skipWhitespace();
    const code = this.#text.charCodeAt(this.#index);
    if (Number.isNaN(code)) this.#fail("unexpected_end", this.#index);
    if (code === 0x7b) return this.#parseObject(depth);
    if (code === 0x5b) return this.#parseArray(depth);
    if (code === 0x22) return this.#parseString();
    if (code === 0x74) return this.#parseLiteral("true", true);
    if (code === 0x66) return this.#parseLiteral("false", false);
    if (code === 0x6e) return this.#parseLiteral("null", null);
    if (code === 0x2d || isDigit(code)) return this.#parseNumber();
    this.#fail("unexpected_token", this.#index, "Expected a JSON value");
  }

  #parseObject(depth: number): JsonObject {
    this.#index += 1;
    this.#skipWhitespace();
    const result: JsonObject = {};
    const seen = new Set<string>();
    if (this.#peek() === 0x7d) {
      this.#index += 1;
      return result;
    }

    while (true) {
      if (this.#index >= this.#text.length) {
        this.#fail("unexpected_end", this.#index, "Unterminated object");
      }
      this.#skipWhitespace();
      if (this.#index >= this.#text.length) {
        this.#fail("unexpected_end", this.#index, "Unterminated object");
      }
      if (this.#peek() !== 0x22) {
        this.#fail("unexpected_token", this.#index, "Object keys must be strings");
      }
      const keyOffset = this.#index;
      const key = this.#parseString();
      if (seen.has(key)) {
        this.#fail("duplicate_key", keyOffset, `Duplicate JSON key: ${key}`);
      }
      seen.add(key);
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
      if (this.#index >= this.#text.length) {
        this.#fail("unexpected_end", this.#index, "Unterminated object");
      }
      if (this.#peek() === 0x7d) {
        this.#fail("unexpected_token", this.#index, "Trailing comma in object");
      }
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
      this.#skipWhitespace();
      const separator = this.#peek();
      if (separator === 0x5d) {
        this.#index += 1;
        return result;
      }
      this.#expect(0x2c, "Expected ',' or ']' in array");
      this.#skipWhitespace();
      if (this.#peek() === 0x5d) {
        this.#fail("unexpected_token", this.#index, "Trailing comma in array");
      }
    }
  }

  #parseString(): string {
    this.#expect(0x22, "Expected string");
    let output = "";
    let outputLength = 0;

    const append = (value: string): void => {
      outputLength += value.length;
      if (outputLength > this.#options.maxStringLength) {
        this.#fail("string_too_long", this.#index);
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
          this.#fail("unexpected_end", this.#index, "Unterminated escape sequence");
        }
        const escaped = this.#text.charAt(this.#index);
        if (escaped === "u") {
          this.#index += 1;
          append(this.#parseUnicodeEscape());
          continue;
        }
        const replacement = SIMPLE_ESCAPES[escaped];
        if (replacement === undefined) {
          this.#fail("invalid_escape", this.#index);
        }
        this.#index += 1;
        append(replacement);
        continue;
      }
      if (code < 0x20) {
        this.#fail("invalid_control_character", this.#index);
      }
      if (code >= 0xd800 && code <= 0xdbff) {
        const low = this.#text.charCodeAt(this.#index + 1);
        if (!(low >= 0xdc00 && low <= 0xdfff)) {
          this.#fail("invalid_unicode_scalar", this.#index, "Lone high surrogate");
        }
        append(this.#text.slice(this.#index, this.#index + 2));
        this.#index += 2;
        continue;
      }
      if (code >= 0xdc00 && code <= 0xdfff) {
        this.#fail("invalid_unicode_scalar", this.#index, "Lone low surrogate");
      }
      append(this.#text.charAt(this.#index));
      this.#index += 1;
    }
    this.#fail("unexpected_end", this.#index, "Unterminated string");
  }

  #parseUnicodeEscape(): string {
    const first = this.#parseHex4();
    if (first >= 0xd800 && first <= 0xdbff) {
      if (
        this.#text.charAt(this.#index) !== "\\" ||
        this.#text.charAt(this.#index + 1) !== "u"
      ) {
        this.#fail(
          "invalid_unicode_scalar",
          this.#index,
          "Escaped high surrogate must be followed by an escaped low surrogate",
        );
      }
      this.#index += 2;
      const second = this.#parseHex4();
      if (!(second >= 0xdc00 && second <= 0xdfff)) {
        this.#fail("invalid_unicode_scalar", this.#index - 4, "Invalid low surrogate");
      }
      return String.fromCharCode(first, second);
    }
    if (first >= 0xdc00 && first <= 0xdfff) {
      this.#fail(
        "invalid_unicode_scalar",
        this.#index - 4,
        "Lone escaped low surrogate",
      );
    }
    return String.fromCharCode(first);
  }

  #parseHex4(): number {
    let result = 0;
    for (let offset = 0; offset < 4; offset += 1) {
      const code = this.#text.charCodeAt(this.#index + offset);
      const value = hexValue(code);
      if (value < 0) {
        this.#fail("invalid_escape", this.#index + offset, "Invalid \\u escape");
      }
      result = result * 16 + value;
    }
    this.#index += 4;
    return result;
  }

  #parseLiteral<T extends boolean | null>(literal: string, value: T): T {
    const offset = this.#index;
    if (this.#text.slice(offset, offset + literal.length) !== literal) {
      this.#fail("unexpected_token", offset, `Expected ${literal}`);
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
      if (isDigit(this.#peek())) {
        this.#fail("invalid_number", this.#index, "Leading zero in number");
      }
    } else if (first >= 0x31 && first <= 0x39) {
      this.#index += 1;
      while (isDigit(this.#peek())) this.#index += 1;
    } else {
      this.#fail("invalid_number", this.#index);
    }

    if (this.#peek() === 0x2e) {
      this.#index += 1;
      if (!isDigit(this.#peek())) {
        this.#fail("invalid_number", this.#index, "Fraction requires digits");
      }
      while (isDigit(this.#peek())) this.#index += 1;
    }

    const exponent = this.#peek();
    if (exponent === 0x65 || exponent === 0x45) {
      this.#index += 1;
      if (this.#peek() === 0x2b || this.#peek() === 0x2d) this.#index += 1;
      if (!isDigit(this.#peek())) {
        this.#fail("invalid_number", this.#index, "Exponent requires digits");
      }
      while (isDigit(this.#peek())) this.#index += 1;
    }

    const value = Number(this.#text.slice(start, this.#index));
    if (!Number.isFinite(value)) {
      this.#fail("number_out_of_range", start);
    }
    return value;
  }

  #skipWhitespace(): void {
    while (this.#index < this.#text.length) {
      const code = this.#text.charCodeAt(this.#index);
      if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
        return;
      }
      this.#index += 1;
    }
  }

  #peek(): number {
    if (this.#index >= this.#text.length) return Number.NaN;
    return this.#text.charCodeAt(this.#index);
  }

  #expect(expected: number, message: string): void {
    if (this.#peek() !== expected) {
      this.#fail("unexpected_token", this.#index, message);
    }
    this.#index += 1;
  }

  #fail(code: StrictJsonErrorCode, offset: number, message?: string): never {
    throw new StrictJsonParseError(code, offset, message);
  }
}

/**
 * Parses strict JSON from a JavaScript string without using JSON.parse.
 *
 * It rejects duplicate keys, non-JSON trailing input and BOM, lone UTF-16 surrogates,
 * control characters in strings, non-finite numbers, and excessive nesting or
 * string sizes. Byte-level callers must perform strict UTF-8 decoding first;
 * this package intentionally has no TextDecoder/DOM/Node dependency.
 */
export function parseStrictJson(input: string, options: StrictJsonOptions = {}): JsonValue {
  if (typeof input !== "string") {
    throw new StrictJsonParseError(
      "input_not_string",
      0,
      "Strict JSON input must be a string",
    );
  }
  if (input.charCodeAt(0) === 0xfeff) {
    throw new StrictJsonParseError("unexpected_bom", 0, "UTF-8 BOM is not allowed");
  }
  const resolved = resolveOptions(options);
  if (input.length > resolved.maxChars) {
    throw new StrictJsonParseError("input_too_large", input.length);
  }
  return new StrictJsonParser(input, resolved).parse();
}

export function stringifyJson(value: JsonValue): string {
  return JSON.stringify(value);
}
