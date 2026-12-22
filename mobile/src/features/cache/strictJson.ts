import { OfflineFoundationError } from './contracts';

const MAX_JSON_DEPTH = 16;
const MAX_OBJECT_KEYS = 4_096;
const MAX_ARRAY_ITEMS = 20_000;
const MAX_STRING_CHARS = 2_000_000;

function invalidJson(): never {
  throw new OfflineFoundationError('invalid_json');
}

export function containsLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function encodeUtf8(value: string): Uint8Array {
  const bytes: number[] = [];
  for (let index = 0; index < value.length; index += 1) {
    let codePoint = value.charCodeAt(index);
    if (codePoint >= 0xd800 && codePoint <= 0xdbff) {
      const low = value.charCodeAt(index + 1);
      if (!(low >= 0xdc00 && low <= 0xdfff)) {
        throw new OfflineFoundationError('invalid_value');
      }
      codePoint = ((codePoint - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
      index += 1;
    } else if (codePoint >= 0xdc00 && codePoint <= 0xdfff) {
      throw new OfflineFoundationError('invalid_value');
    }

    if (codePoint <= 0x7f) {
      bytes.push(codePoint);
    } else if (codePoint <= 0x7ff) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint <= 0xffff) {
      bytes.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }
  return Uint8Array.from(bytes);
}

export function decodeUtf8(bytes: Uint8Array): string {
  let output = '';
  for (let index = 0; index < bytes.length; index += 1) {
    const first = bytes[index]!;
    let codePoint: number;
    if (first <= 0x7f) {
      codePoint = first;
    } else if (first >= 0xc2 && first <= 0xdf) {
      const second = bytes[index + 1];
      if (second === undefined || (second & 0xc0) !== 0x80) invalidJson();
      codePoint = ((first & 0x1f) << 6) | (second & 0x3f);
      index += 1;
    } else if (first >= 0xe0 && first <= 0xef) {
      const second = bytes[index + 1];
      const third = bytes[index + 2];
      if (
        second === undefined ||
        third === undefined ||
        (second & 0xc0) !== 0x80 ||
        (third & 0xc0) !== 0x80 ||
        (first === 0xe0 && second < 0xa0) ||
        (first === 0xed && second >= 0xa0)
      ) {
        invalidJson();
      }
      codePoint = ((first & 0x0f) << 12) | ((second & 0x3f) << 6) | (third & 0x3f);
      index += 2;
    } else if (first >= 0xf0 && first <= 0xf4) {
      const second = bytes[index + 1];
      const third = bytes[index + 2];
      const fourth = bytes[index + 3];
      if (
        second === undefined ||
        third === undefined ||
        fourth === undefined ||
        (second & 0xc0) !== 0x80 ||
        (third & 0xc0) !== 0x80 ||
        (fourth & 0xc0) !== 0x80 ||
        (first === 0xf0 && second < 0x90) ||
        (first === 0xf4 && second >= 0x90)
      ) {
        invalidJson();
      }
      codePoint =
        ((first & 0x07) << 18) |
        ((second & 0x3f) << 12) |
        ((third & 0x3f) << 6) |
        (fourth & 0x3f);
      index += 3;
    } else {
      invalidJson();
    }
    output += String.fromCodePoint(codePoint);
  }
  return output;
}

export function utf8ByteLength(value: string): number {
  return encodeUtf8(value).byteLength;
}

class StrictJsonParser {
  readonly #source: string;
  #index = 0;

  constructor(source: string) {
    this.#source = source;
  }

  parse(): unknown {
    if (!this.#source || this.#source.charCodeAt(0) === 0xfeff) invalidJson();
    this.#skipWhitespace();
    const value = this.#parseValue(0);
    this.#skipWhitespace();
    if (this.#index !== this.#source.length) invalidJson();
    return value;
  }

  #skipWhitespace(): void {
    while (this.#index < this.#source.length) {
      const code = this.#source.charCodeAt(this.#index);
      if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) break;
      this.#index += 1;
    }
  }

  #parseValue(depth: number): unknown {
    if (depth > MAX_JSON_DEPTH) invalidJson();
    this.#skipWhitespace();
    const char = this.#source[this.#index];
    if (char === '{') return this.#parseObject(depth + 1);
    if (char === '[') return this.#parseArray(depth + 1);
    if (char === '"') return this.#parseString();
    if (char === '-' || (char && char >= '0' && char <= '9')) return this.#parseNumber();
    if (this.#source.startsWith('true', this.#index)) {
      this.#index += 4;
      return true;
    }
    if (this.#source.startsWith('false', this.#index)) {
      this.#index += 5;
      return false;
    }
    if (this.#source.startsWith('null', this.#index)) {
      this.#index += 4;
      return null;
    }
    return invalidJson();
  }

  #parseObject(depth: number): Record<string, unknown> {
    const output: Record<string, unknown> = {};
    const seen = new Set<string>();
    this.#index += 1;
    this.#skipWhitespace();
    if (this.#source[this.#index] === '}') {
      this.#index += 1;
      return output;
    }
    for (let count = 0; count < MAX_OBJECT_KEYS; count += 1) {
      this.#skipWhitespace();
      if (this.#source[this.#index] !== '"') invalidJson();
      const key = this.#parseString();
      if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
        invalidJson();
      }
      if (seen.has(key)) invalidJson();
      seen.add(key);
      this.#skipWhitespace();
      if (this.#source[this.#index] !== ':') invalidJson();
      this.#index += 1;
      output[key] = this.#parseValue(depth);
      this.#skipWhitespace();
      const separator = this.#source[this.#index];
      if (separator === '}') {
        this.#index += 1;
        return output;
      }
      if (separator !== ',') invalidJson();
      this.#index += 1;
    }
    return invalidJson();
  }

  #parseArray(depth: number): unknown[] {
    const output: unknown[] = [];
    this.#index += 1;
    this.#skipWhitespace();
    if (this.#source[this.#index] === ']') {
      this.#index += 1;
      return output;
    }
    for (let count = 0; count < MAX_ARRAY_ITEMS; count += 1) {
      output.push(this.#parseValue(depth));
      this.#skipWhitespace();
      const separator = this.#source[this.#index];
      if (separator === ']') {
        this.#index += 1;
        return output;
      }
      if (separator !== ',') invalidJson();
      this.#index += 1;
    }
    return invalidJson();
  }

  #parseString(): string {
    this.#index += 1;
    let output = '';
    while (this.#index < this.#source.length) {
      const char = this.#source[this.#index]!;
      const code = char.charCodeAt(0);
      if (char === '"') {
        this.#index += 1;
        if (containsLoneSurrogate(output)) invalidJson();
        if (output.length > MAX_STRING_CHARS) invalidJson();
        return output;
      }
      if (code < 0x20) invalidJson();
      if (char !== '\\') {
        output += char;
        this.#index += 1;
        continue;
      }
      this.#index += 1;
      const escape = this.#source[this.#index];
      if (!escape) invalidJson();
      const escapes: Record<string, string> = {
        '"': '"',
        '\\': '\\',
        '/': '/',
        b: '\b',
        f: '\f',
        n: '\n',
        r: '\r',
        t: '\t',
      };
      if (escape === 'u') {
        const hex = this.#source.slice(this.#index + 1, this.#index + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) invalidJson();
        output += String.fromCharCode(Number.parseInt(hex, 16));
        this.#index += 5;
        continue;
      }
      const mapped = escapes[escape];
      if (mapped === undefined) invalidJson();
      output += mapped;
      this.#index += 1;
    }
    return invalidJson();
  }

  #parseNumber(): number {
    const match =
      /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(
        this.#source.slice(this.#index),
      );
    if (!match) invalidJson();
    const raw = match[0];
    const next = this.#source[this.#index + raw.length];
    if (next && /[0-9A-Za-z._-]/.test(next)) invalidJson();
    this.#index += raw.length;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) invalidJson();
    return parsed;
  }
}

export function decodeStrictJson(bytes: Uint8Array): unknown {
  const source = decodeUtf8(bytes);
  return new StrictJsonParser(source).parse();
}

export function encodeJsonBytes(value: unknown): Uint8Array {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new OfflineFoundationError('invalid_value');
  }
  if (serialized === undefined) throw new OfflineFoundationError('invalid_value');
  return encodeUtf8(serialized);
}
