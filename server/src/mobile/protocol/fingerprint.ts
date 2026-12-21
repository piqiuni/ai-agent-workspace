import { createHash } from "node:crypto";
import type { JsonObject, JsonValue } from "@sovrel/mobile-contracts";

export function canonicalJson(value: JsonValue): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Canonical JSON rejects non-finite numbers");
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key]!)}`).join(",")}}`;
}

export interface OperationFingerprintInput {
  readonly capabilityId: string;
  readonly method: string;
  readonly methodRevision: number;
  readonly params: JsonObject;
}

export function operationFingerprint(input: OperationFingerprintInput): string {
  const material: JsonValue = {
    v: 1,
    capabilityId: input.capabilityId,
    method: input.method,
    methodRevision: input.methodRevision,
    params: input.params,
  };
  return createHash("sha256").update(canonicalJson(material), "utf8").digest("hex");
}
