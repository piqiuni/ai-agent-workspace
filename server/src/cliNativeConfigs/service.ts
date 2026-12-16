import type { HostRow } from "../db.js";
import { getHost } from "../db.js";

import {
  descriptorFor,
  nativeConfigCapability,
  nativeConfigLocation,
} from "./providers.js";
import {
  editJsoncScalars,
  editTomlScalars,
  readJsoncFields,
  readTomlFields,
} from "./editors.js";
import {
  configDigest,
  listNativeBackups,
  readNativeConfig,
  restoreNativeBackup,
  writeNativeConfig,
} from "./io.js";
import {
  CliNativeConfigError,
  fieldMap,
  type CliNativeApplyResult,
  type CliNativeConfigProvider,
  type CliNativeConfigView,
  type CliNativePreview,
  type CliNativeProviderDescriptor,
} from "./types.js";

function hostFor(userId: string, hostId: string): HostRow {
  const host = getHost(userId, hostId);
  if (!host) throw new CliNativeConfigError(404, "host_not_found", "host was not found");
  return host;
}

function providerFor(raw: unknown): CliNativeConfigProvider {
  const provider = String(raw ?? "").trim();
  if (provider !== "codex" && provider !== "claude-code" && provider !== "agy") {
    throw new CliNativeConfigError(400, "config_provider_unsupported", "provider is unsupported");
  }
  return provider;
}

function parseFields(
  descriptor: CliNativeProviderDescriptor,
  content: string,
): Record<string, string> {
  if (!content.trim()) return {};
  return descriptor.format === "toml"
    ? readTomlFields(content, descriptor.fields.map((field) => field.path))
    : readJsoncFields(content, descriptor.fields.map((field) => field.path));
}

function editFields(
  descriptor: CliNativeProviderDescriptor,
  content: string,
  fields: Record<string, string>,
): { text: string; unknownFieldCount: number } {
  const allowed = descriptor.fields.map((field) => field.path);
  return descriptor.format === "toml"
    ? editTomlScalars(content, fields, allowed)
    : editJsoncScalars(content, fields, allowed);
}

function unavailableView(
  provider: CliNativeConfigProvider,
  hostId: string,
  pathLabel: string,
  capability: ReturnType<typeof nativeConfigCapability>,
  descriptor: CliNativeProviderDescriptor,
): CliNativeConfigView {
  return {
    provider,
    hostId,
    available: false,
    code: capability.code,
    reason: capability.reason,
    pathLabel,
    exists: false,
    fields: {},
    unknownFieldCount: 0,
    revision: null,
    fieldsSupported: [...descriptor.fields],
    backups: [],
    effectiveAt: "next-session",
  };
}

export async function viewNativeConfig(
  userId: string,
  hostId: string,
  rawProvider: unknown,
): Promise<CliNativeConfigView> {
  const provider = providerFor(rawProvider);
  const host = hostFor(userId, hostId);
  const descriptor = descriptorFor(provider);
  const location = nativeConfigLocation(host, provider);
  const capability = nativeConfigCapability(userId, host, provider);
  if (!capability.available) {
    return unavailableView(provider, host.id, location.pathLabel, capability, descriptor);
  }
  const read = await readNativeConfig(host, location);
  let unknownFieldCount = 0;
  if (read.content.trim()) {
    try {
      unknownFieldCount = editFields(descriptor, read.content, {}).unknownFieldCount;
    } catch {
      unknownFieldCount = 0;
    }
  }
  return {
    provider,
    hostId: host.id,
    available: true,
    code: null,
    reason: null,
    pathLabel: location.pathLabel,
    exists: read.exists,
    fields: parseFields(descriptor, read.content),
    unknownFieldCount,
    revision: read.revision,
    fieldsSupported: [...descriptor.fields],
    backups: read.backups,
    effectiveAt: "next-session",
  };
}

export async function previewNativeConfig(
  userId: string,
  hostId: string,
  rawProvider: unknown,
  rawFields: unknown,
): Promise<CliNativePreview> {
  const provider = providerFor(rawProvider);
  const host = hostFor(userId, hostId);
  const descriptor = descriptorFor(provider);
  const location = nativeConfigLocation(host, provider);
  const capability = nativeConfigCapability(userId, host, provider);
  if (!capability.available) {
    throw new CliNativeConfigError(
      capability.code === "config_cli_missing" ? 409 : 400,
      capability.code ?? "config_unavailable",
      capability.reason ?? "native config editing is unavailable",
    );
  }
  const fields = fieldMap(descriptor, rawFields);
  const read = await readNativeConfig(host, location);
  const current = parseFields(descriptor, read.content);
  const edited = editFields(descriptor, read.content, fields);
  const diff = descriptor.fields
    .filter((field) => fields[field.path] !== undefined || current[field.path] !== undefined)
    .map((field) => ({
      field: field.path,
      current: current[field.path] ?? "",
      target: fields[field.path] ?? current[field.path] ?? "",
      changed: (current[field.path] ?? "") !== (fields[field.path] ?? current[field.path] ?? ""),
    }));
  return {
    provider,
    hostId: host.id,
    pathLabel: location.pathLabel,
    revision: read.revision,
    nextDigest: configDigest(provider, edited.text),
    diff,
    unknownFieldCount: edited.unknownFieldCount,
  };
}

export async function applyNativeConfig(
  userId: string,
  hostId: string,
  rawProvider: unknown,
  rawFields: unknown,
  body: Record<string, unknown>,
): Promise<CliNativeApplyResult> {
  if (body.confirmed !== true) {
    throw new CliNativeConfigError(
      400,
      "config_confirmation_required",
      "explicit confirmation is required before writing a native CLI config",
    );
  }
  const provider = providerFor(rawProvider);
  const host = hostFor(userId, hostId);
  const descriptor = descriptorFor(provider);
  const location = nativeConfigLocation(host, provider);
  const capability = nativeConfigCapability(userId, host, provider);
  if (!capability.available) {
    throw new CliNativeConfigError(
      409,
      capability.code ?? "config_unavailable",
      capability.reason ?? "native config editing is unavailable",
    );
  }
  const fields = fieldMap(descriptor, rawFields);
  const read = await readNativeConfig(host, location);
  const expectedDigest =
    typeof body.expectedDigest === "string" && body.expectedDigest.trim()
      ? body.expectedDigest.trim()
      : null;
  if (expectedDigest && expectedDigest !== read.revision.digest) {
    throw new CliNativeConfigError(
      409,
      "config_revision_conflict",
      "native config changed after preview; reload and compare before applying",
    );
  }
  const edited = editFields(descriptor, read.content, fields);
  const written = await writeNativeConfig(host, location, edited.text);
  const verified = await readNativeConfig(host, location);
  const parsed = parseFields(descriptor, verified.content);
  if (Buffer.byteLength(verified.content, "utf8") !== written.revision.size) {
    try {
      if (written.backupId) {
        await restoreNativeBackup(host, location, written.backupId);
      }
    } catch {
      /* preserve the original write error */
    }
    throw new CliNativeConfigError(
      500,
      "config_write_rollback",
      "native config did not match the written payload; backup was restored",
    );
  }
  for (const [field, value] of Object.entries(fields)) {
    if (parsed[field] !== value) {
      try {
        if (written.backupId) {
          await restoreNativeBackup(host, location, written.backupId);
        }
      } catch {
        /* preserve the original validation error */
      }
      throw new CliNativeConfigError(
        500,
        "config_write_rollback",
        `native config validation failed for ${field}; backup was restored`,
      );
    }
  }
  return {
    provider,
    hostId: host.id,
    applied: true,
    backupId: written.backupId,
    revision: verified.revision,
    validation: "re-read",
    effectiveAt: "next-session",
    fields,
  };
}

export async function rollbackNativeConfig(
  userId: string,
  hostId: string,
  rawProvider: unknown,
  body: Record<string, unknown>,
): Promise<CliNativeApplyResult> {
  if (body.confirmed !== true) {
    throw new CliNativeConfigError(
      400,
      "config_confirmation_required",
      "explicit confirmation is required before restoring a native CLI config",
    );
  }
  const provider = providerFor(rawProvider);
  const host = hostFor(userId, hostId);
  const descriptor = descriptorFor(provider);
  const location = nativeConfigLocation(host, provider);
  const capability = nativeConfigCapability(userId, host, provider);
  if (!capability.available) {
    throw new CliNativeConfigError(
      409,
      capability.code ?? "config_unavailable",
      capability.reason ?? "native config editing is unavailable",
    );
  }
  const backupId = String(body.backupId ?? "").trim();
  if (!backupId) {
    throw new CliNativeConfigError(400, "config_backup_invalid", "backupId is required");
  }
  const written = await restoreNativeBackup(host, location, backupId);
  const verified = await readNativeConfig(host, location);
  return {
    provider,
    hostId: host.id,
    applied: true,
    backupId,
    revision: verified.revision,
    validation: "re-read",
    effectiveAt: "next-session",
    fields: parseFields(descriptor, verified.content),
  };
}

export async function nativeBackups(
  userId: string,
  hostId: string,
  rawProvider: unknown,
): Promise<{ provider: CliNativeConfigProvider; hostId: string; backups: unknown[] }> {
  const provider = providerFor(rawProvider);
  const host = hostFor(userId, hostId);
  const location = nativeConfigLocation(host, provider);
  const capability = nativeConfigCapability(userId, host, provider);
  if (!capability.available) {
    throw new CliNativeConfigError(
      409,
      capability.code ?? "config_unavailable",
      capability.reason ?? "native config editing is unavailable",
    );
  }
  return {
    provider,
    hostId: host.id,
    backups: await listNativeBackups(host, location),
  };
}

export function parseNativeProvider(raw: unknown): CliNativeConfigProvider {
  return providerFor(raw);
}
