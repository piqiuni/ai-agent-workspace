import { concatBytes, utf8Encode, writeU32be, writeU64be } from "./bytes.js";
import { P2pContractError } from "./errors.js";

export type CanonicalValue =
  | string
  | number
  | boolean
  | Uint8Array
  | readonly CanonicalValue[];

function encodeValueBytes(value: CanonicalValue): Uint8Array {
  if (typeof value === "string") return utf8Encode(value);
  if (typeof value === "boolean") return Uint8Array.of(value ? 1 : 0);
  if (value instanceof Uint8Array) return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new P2pContractError(
        "expected_integer",
        "Canonical integer values must be non-negative safe integers",
        "$",
      );
    }
    const bytes = new Uint8Array(8);
    writeU64be(bytes, 0, value);
    return bytes;
  }
  if (Array.isArray(value)) {
    const count = new Uint8Array(4);
    writeU32be(count, 0, value.length);
    return concatBytes(count, ...value.map((item) => lengthPrefix(item)));
  }
  throw new P2pContractError("invalid_format", "Unsupported canonical value", "$");
}

export function lengthPrefix(value: CanonicalValue): Uint8Array {
  const encoded = encodeValueBytes(value);
  if (encoded.length > 0xffff_ffff) {
    throw new P2pContractError("out_of_range", "Canonical field exceeds u32 length", "$");
  }
  const prefix = new Uint8Array(4);
  writeU32be(prefix, 0, encoded.length);
  return concatBytes(prefix, encoded);
}

export function encodeDomainFields(
  domain: string,
  fields: readonly CanonicalValue[],
): Uint8Array {
  return concatBytes(utf8Encode(domain), ...fields.map((field) => lengthPrefix(field)));
}

function assertJsonString(value: string, path: string): string {
  utf8Encode(value);
  return JSON.stringify(value);
}

function canonicalJsonText(value: unknown, path: string): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return assertJsonString(value, path);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new P2pContractError(
        "expected_integer",
        "Canonical JSON only accepts safe integer numbers",
        path,
      );
    }
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item, index) => canonicalJsonText(item, `${path}[${index}]`)).join(",")}]`;
  }
  if (value !== null && typeof value === "object" && !(value instanceof Uint8Array)) {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const entries = keys.map((key) => {
      const child = record[key];
      if (child === undefined) {
        throw new P2pContractError(
          "invalid_format",
          "Undefined values are not canonical JSON",
          `${path}.${key}`,
        );
      }
      return `${assertJsonString(key, `${path}.${key}`)}:${canonicalJsonText(child, `${path}.${key}`)}`;
    });
    return `{${entries.join(",")}}`;
  }
  throw new P2pContractError("invalid_format", "Value is not canonical JSON data", path);
}

export function canonicalJsonBytes(value: unknown): Uint8Array {
  return utf8Encode(canonicalJsonText(value, "$"));
}
