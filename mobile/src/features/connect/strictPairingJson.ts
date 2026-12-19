const MAX_PAYLOAD_CHARS = 16_384;
const MAX_STRING_CHARS = 4_096;
const MAX_OBJECT_KEYS = 64;
const MAX_ARRAY_ITEMS = 16;
const MAX_DEPTH = 10;

export type StrictJsonFailure =
  | 'payload_too_large'
  | 'invalid_json'
  | 'duplicate_key'
  | 'invalid_number'
  | 'limit_exceeded';

export type StrictJsonResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: StrictJsonFailure };

class ParseFailure extends Error {
  readonly reason: StrictJsonFailure;

  constructor(reason: StrictJsonFailure) {
    super(reason);
    this.reason = reason;
  }
}

function fail(reason: StrictJsonFailure): never {
  throw new ParseFailure(reason);
}

function hasLoneSurrogate(value: string): boolean {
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

class StrictJsonParser {
  readonly #source: string;
  #index = 0;

  constructor(source: string) {
    this.#source = source;
  }

  parse(): unknown {
    this.#skipWhitespace();
    const value = this.#parseValue(0);
    this.#skipWhitespace();
    if (this.#index !== this.#source.length) fail('invalid_json');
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
    if (depth > MAX_DEPTH) fail('limit_exceeded');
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
    return fail('invalid_json');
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
      if (this.#source[this.#index] !== '"') fail('invalid_json');
      const key = this.#parseString();
      if (
        key === '__proto__' ||
        key === 'prototype' ||
        key === 'constructor'
      ) {
        fail('invalid_json');
      }
      if (seen.has(key)) fail('duplicate_key');
      seen.add(key);
      this.#skipWhitespace();
      if (this.#source[this.#index] !== ':') fail('invalid_json');
      this.#index += 1;
      output[key] = this.#parseValue(depth);
      this.#skipWhitespace();
      const separator = this.#source[this.#index];
      if (separator === '}') {
        this.#index += 1;
        return output;
      }
      if (separator !== ',') fail('invalid_json');
      this.#index += 1;
    }
    return fail('limit_exceeded');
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
      if (separator !== ',') fail('invalid_json');
      this.#index += 1;
    }
    return fail('limit_exceeded');
  }

  #parseString(): string {
    this.#index += 1;
    let output = '';
    while (this.#index < this.#source.length) {
      const char = this.#source[this.#index]!;
      const code = char.charCodeAt(0);
      if (char === '"') {
        this.#index += 1;
        if (hasLoneSurrogate(output)) fail('invalid_json');
        if (output.length > MAX_STRING_CHARS) fail('limit_exceeded');
        return output;
      }
      if (code < 0x20) fail('invalid_json');
      if (char !== '\\') {
        output += char;
        this.#index += 1;
        continue;
      }
      this.#index += 1;
      const escape = this.#source[this.#index];
      if (!escape) fail('invalid_json');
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
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('invalid_json');
        output += String.fromCharCode(Number.parseInt(hex, 16));
        this.#index += 5;
        continue;
      }
      const mapped = escapes[escape];
      if (mapped === undefined) fail('invalid_json');
      output += mapped;
      this.#index += 1;
    }
    return fail('invalid_json');
  }

  #parseNumber(): number {
    const match =
      /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(
        this.#source.slice(this.#index),
      );
    if (!match) fail('invalid_number');
    const raw = match[0];
    const next = this.#source[this.#index + raw.length];
    if (next && /[0-9A-Za-z._-]/.test(next)) fail('invalid_number');
    this.#index += raw.length;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) fail('invalid_number');
    return parsed;
  }
}

export function parseStrictPairingJson(input: string): StrictJsonResult {
  if (typeof input !== 'string') return { ok: false, error: 'invalid_json' };
  if (input.length > MAX_PAYLOAD_CHARS) return { ok: false, error: 'payload_too_large' };
  if (!input.trim() || input.charCodeAt(0) === 0xfeff) {
    return { ok: false, error: 'invalid_json' };
  }
  try {
    return { ok: true, value: new StrictJsonParser(input).parse() };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof ParseFailure ? error.reason : 'invalid_json',
    };
  }
}
