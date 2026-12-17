import type { ProviderId } from "../contracts.js";

export type CliNativeConfigProvider = ProviderId;

export type CliNativeFieldKind = "text" | "enum";

export interface CliNativeFieldDescriptor {
  /** Stable field id; for JSON providers this may be a dotted path. */
  path: string;
  label: string;
  kind: CliNativeFieldKind;
  choices?: readonly string[];
  maxLength?: number;
}

export interface CliNativeProviderDescriptor {
  provider: CliNativeConfigProvider;
  format: "toml" | "jsonc";
  fields: readonly CliNativeFieldDescriptor[];
}

export interface CliNativeConfigRevision {
  digest: string;
  size: number;
  mtimeMs: number | null;
}

export interface CliNativeBackupView {
  backupId: string;
  createdAt: number;
  size: number;
  digest: string;
}

export interface CliNativeConfigView {
  provider: CliNativeConfigProvider;
  hostId: string;
  available: boolean;
  code: string | null;
  reason: string | null;
  pathLabel: string;
  exists: boolean;
  fields: Record<string, string>;
  unknownFieldCount: number;
  revision: CliNativeConfigRevision | null;
  fieldsSupported: CliNativeFieldDescriptor[];
  backups: CliNativeBackupView[];
  effectiveAt: "next-session";
}

export interface CliNativeFieldDiff {
  field: string;
  current: string;
  target: string;
  changed: boolean;
}

export interface CliNativePreview {
  provider: CliNativeConfigProvider;
  hostId: string;
  pathLabel: string;
  revision: CliNativeConfigRevision;
  nextDigest: string;
  diff: CliNativeFieldDiff[];
  unknownFieldCount: number;
}

export interface CliNativeApplyResult {
  provider: CliNativeConfigProvider;
  hostId: string;
  applied: true;
  backupId: string;
  revision: CliNativeConfigRevision;
  validation: "re-read" | "cli-version";
  effectiveAt: "next-session";
  fields: Record<string, string>;
}

export class CliNativeConfigError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CliNativeConfigError";
  }
}

export function fieldMap(
  descriptor: CliNativeProviderDescriptor,
  input: unknown,
): Record<string, string> {
  if (input === undefined || input === null) return {};
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new CliNativeConfigError(400, "config_validation_failed", "fields must be an object");
  }
  const raw = input as Record<string, unknown>;
  const byPath = new Map(descriptor.fields.map((field) => [field.path, field]));
  const values: Record<string, string> = {};
  for (const [path, value] of Object.entries(raw)) {
    const field = byPath.get(path);
    if (!field) {
      throw new CliNativeConfigError(
        400,
        "config_field_unsupported",
        `field ${path} is not a whitelisted native config field`,
      );
    }
    if (typeof value !== "string") {
      throw new CliNativeConfigError(
        400,
        "config_validation_failed",
        `field ${path} must be a string`,
      );
    }
    const trimmed = value.trim();
    if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
      throw new CliNativeConfigError(
        400,
        "config_validation_failed",
        `field ${path} is empty or contains control characters`,
      );
    }
    if (field.maxLength && trimmed.length > field.maxLength) {
      throw new CliNativeConfigError(
        400,
        "config_validation_failed",
        `field ${path} exceeds ${field.maxLength} characters`,
      );
    }
    if (field.choices && !field.choices.includes(trimmed)) {
      throw new CliNativeConfigError(
        400,
        "config_validation_failed",
        `field ${path} must be one of ${field.choices.join(", ")}`,
      );
    }
    values[path] = trimmed;
  }
  if (Object.keys(values).length === 0) {
    throw new CliNativeConfigError(400, "config_validation_failed", "at least one field is required");
  }
  return values;
}
