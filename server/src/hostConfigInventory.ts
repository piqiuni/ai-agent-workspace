import fs from "node:fs";
import {
  PROVIDER_IDS,
  type ProviderId,
  type ProviderLoginStatus,
  type ProviderProbe,
  type ProviderProbeAvailability,
  type ProviderProbeErrorKind,
} from "./contracts.js";
import type { HostConfig, HostRow } from "./db.js";
import { latestProviderProbe } from "./provider-probe.js";
import { enabledHostProviders } from "./hostProviderEnablement.js";
import { runRemoteAsync, type RemoteAsyncResult } from "./rpc/host-connection.js";

/**
 * Read-only classification of a stored Host configuration. It never writes to
 * the database, never reads credential or configuration file contents, and
 * never resolves an unset path through a default home directory.
 */
export type HostConfigFieldClass = "syncable" | "reference" | "local-only" | "authorization";

export type HostConfigFieldKind = "profile" | "path" | "url" | "target" | "identity" | "runtime";

export interface HostConfigInventoryField {
  field: string;
  class: HostConfigFieldClass;
  kind: HostConfigFieldKind;
  present: boolean;
}

export type HostConfigPathState =
  | "unset"
  | "not_checked"
  | "resolves"
  | "missing"
  | "unsupported"
  | "disabled"
  | "timeout"
  | "error"
  | "invalid";

export type HostConfigPathKind = "file" | "directory" | "other" | null;

export interface HostConfigPathReference {
  field: string;
  scope: "gateway" | "host";
  state: HostConfigPathState;
  kind: HostConfigPathKind;
}

export interface HostConfigUnknownField {
  field: string;
  valueType: "string" | "number" | "boolean" | "array" | "object" | "null";
}

export interface HostConfigInventoryProviderProbe {
  provider: ProviderId;
  cached: boolean;
  availability: ProviderProbeAvailability | null;
  version: string | null;
  loginStatus: ProviderLoginStatus | null;
  probedAt: number | null;
  expiresAt: number | null;
  error: string | null;
  /** Stable provider probe failure vocabulary; null when the CLI answered. */
  errorKind: ProviderProbeErrorKind | null;
}

export interface HostConfigInventory {
  hostId: string;
  kind: HostConfig["kind"];
  /** Hosts.updated_at: a monotonic per-Host configuration revision. */
  configRevision: number;
  validate: boolean;
  generatedAt: number;
  fields: HostConfigInventoryField[];
  pathReferences: HostConfigPathReference[];
  unknownFields: HostConfigUnknownField[];
  providerProbes: HostConfigInventoryProviderProbe[];
}

interface FieldRule {
  class: HostConfigFieldClass;
  kind: HostConfigFieldKind;
  /**
   * Filesystem fields are either read by the Gateway (`gateway`, e.g. an SSH
   * identity file) or executed inside the Host (`host`, e.g. CODEX_HOME).
   */
  pathScope?: "gateway" | "host";
}

/**
 * Classification follows the design's Profile / SecretRef split:
 * - syncable: profile-shaped preferences that could be offered for explicit sync
 * - reference: machine or endpoint references that must be re-pointed per Host
 * - local-only: adapter semantics and runtime preferences of this Gateway row
 * - authorization: credential/trust references that are never sync candidates
 */
const FIELD_RULES: Record<string, FieldRule> = {
  name: { class: "local-only", kind: "profile" },
  kind: { class: "local-only", kind: "profile" },
  platform: { class: "local-only", kind: "runtime" },
  caseSensitivity: { class: "local-only", kind: "runtime" },
  homePath: { class: "local-only", kind: "path", pathScope: "gateway" },
  sshTarget: { class: "reference", kind: "target" },
  sshPort: { class: "reference", kind: "target" },
  sshKeyPath: { class: "authorization", kind: "path", pathScope: "gateway" },
  sshKnownHostsPath: { class: "authorization", kind: "path", pathScope: "gateway" },
  codexSshTransport: { class: "syncable", kind: "profile" },
  wsUrl: { class: "reference", kind: "url" },
  codexHome: { class: "reference", kind: "path", pathScope: "host" },
  codexBin: { class: "reference", kind: "path", pathScope: "host" },
  claudeBin: { class: "reference", kind: "path", pathScope: "host" },
  agyBin: { class: "reference", kind: "path", pathScope: "host" },
  claudeHome: { class: "reference", kind: "path", pathScope: "host" },
  proxySocket: { class: "reference", kind: "path", pathScope: "gateway" },
  agentId: { class: "local-only", kind: "identity" },
  agentAlias: { class: "local-only", kind: "identity" },
  providers: { class: "syncable", kind: "profile" },
  enabled: { class: "local-only", kind: "runtime" },
};

const PATH_RULES = Object.entries(FIELD_RULES).filter(
  ([, rule]) => rule.kind === "path" && rule.pathScope !== undefined,
) as Array<[string, FieldRule]>;

const MAX_PATH_LENGTH = 1024;
const REMOTE_PATH_TIMEOUT_MS = 8_000;
const REMOTE_CONNECT_TIMEOUT_SECONDS = 5;

const SSH_PATH_PROBE = `
for p in "$@"; do
  if [ ! -e "$p" ]; then
    printf 'missing\\n'
  elif [ -d "$p" ]; then
    printf 'directory\\n'
  elif [ -f "$p" ]; then
    printf 'file\\n'
  else
    printf 'other\\n'
  fi
done
`;

export interface HostConfigInventoryRuntime {
  now?: number;
  /** Test seam: replaces the bounded SSH path probe. */
  runRemoteAsync?: (
    config: HostConfig,
    command: string[],
    timeoutMs?: number,
    connectTimeoutSeconds?: number,
  ) => Promise<RemoteAsyncResult>;
  /** Test seam: replaces the passive cached Provider probe lookup. */
  cachedProbe?: (
    userId: string,
    hostId: string,
    provider: ProviderId,
    now: number,
  ) => ProviderProbe | null;
}

export interface HostConfigInventoryOptions {
  validate?: boolean;
  runtime?: HostConfigInventoryRuntime;
}

interface PathObservation {
  state: HostConfigPathState;
  kind: HostConfigPathKind;
}

function valueTypeOf(value: unknown): HostConfigUnknownField["valueType"] {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "string") return "string";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  return "object";
}

function present(config: HostConfig, field: string): boolean {
  const value = config[field as keyof HostConfig];
  if (value === undefined) return false;
  if (typeof value === "string") return value.trim() !== "";
  return true;
}

function pathValue(config: HostConfig, field: string): string | null {
  const value = config[field as keyof HostConfig];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function inspectLocalPath(target: string): PathObservation {
  try {
    // Metadata only: no file contents, no directory traversal.
    const stat = fs.statSync(target, { throwIfNoEntry: false });
    if (!stat) return { state: "missing", kind: null };
    return {
      state: "resolves",
      kind: stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other",
    };
  } catch {
    return { state: "error", kind: null };
  }
}

async function inspectRemotePaths(
  config: HostConfig,
  targets: string[],
  runtime: HostConfigInventoryRuntime,
): Promise<Map<string, PathObservation>> {
  const run = runtime.runRemoteAsync ?? runRemoteAsync;
  const observations = new Map<string, PathObservation>();
  try {
    const result = await run(
      config,
      ["sh", "-c", SSH_PATH_PROBE, "sh", ...targets],
      REMOTE_PATH_TIMEOUT_MS,
      REMOTE_CONNECT_TIMEOUT_SECONDS,
    );
    if (result.timedOut) {
      for (const target of targets) observations.set(target, { state: "timeout", kind: null });
      return observations;
    }
    if (!result.ok) {
      for (const target of targets) observations.set(target, { state: "error", kind: null });
      return observations;
    }
    const lines = result.stdout.split(/\r?\n/);
    for (const [index, target] of targets.entries()) {
      const line = lines[index]?.trim();
      if (line === "missing") observations.set(target, { state: "missing", kind: null });
      else if (line === "directory" || line === "file" || line === "other") {
        observations.set(target, { state: "resolves", kind: line });
      } else {
        observations.set(target, { state: "error", kind: null });
      }
    }
    return observations;
  } catch {
    for (const target of targets) observations.set(target, { state: "error", kind: null });
    return observations;
  }
}

function unvalidatedPath(
  config: HostConfig,
  field: string,
  rule: FieldRule,
): HostConfigPathReference {
  const scope = rule.pathScope ?? "gateway";
  return {
    field,
    scope,
    state: pathValue(config, field) ? "not_checked" : "unset",
    kind: null,
  };
}

async function validatePaths(
  config: HostConfig,
  runtime: HostConfigInventoryRuntime,
): Promise<HostConfigPathReference[]> {
  const references = new Map<string, HostConfigPathReference>();
  const remotePaths: Array<{ field: string; target: string }> = [];

  for (const [field, rule] of PATH_RULES) {
    const scope = rule.pathScope ?? "gateway";
    const target = pathValue(config, field);
    if (!target) {
      references.set(field, { field, scope, state: "unset", kind: null });
      continue;
    }
    if (target.length > MAX_PATH_LENGTH || /[\u0000-\u001f]/.test(target)) {
      references.set(field, { field, scope, state: "invalid", kind: null });
      continue;
    }
    if (config.kind !== "local" && config.kind !== "ssh") {
      references.set(field, { field, scope, state: "unsupported", kind: null });
      continue;
    }
    if (config.enabled === false) {
      references.set(field, { field, scope, state: "disabled", kind: null });
      continue;
    }
    if (scope === "gateway" || config.kind === "local") {
      references.set(field, { field, scope, ...inspectLocalPath(target) });
      continue;
    }
    remotePaths.push({ field, target });
  }

  if (remotePaths.length > 0) {
    const observations = await inspectRemotePaths(
      config,
      remotePaths.map((entry) => entry.target),
      runtime,
    );
    for (const { field, target } of remotePaths) {
      references.set(field, {
        field,
        scope: "host",
        ...(observations.get(target) ?? { state: "error", kind: null }),
      });
    }
  }

  return PATH_RULES.map(([field]) => references.get(field)!);
}

function summarizeProbe(provider: ProviderId, probe: ProviderProbe | null): HostConfigInventoryProviderProbe {
  if (!probe) {
    return {
      provider,
      cached: false,
      availability: null,
      version: null,
      loginStatus: null,
      probedAt: null,
      expiresAt: null,
      error: null,
      errorKind: null,
    };
  }
  return {
    provider,
    cached: true,
    availability: probe.availability,
    version: probe.version,
    loginStatus: probe.loginStatus ?? null,
    probedAt: probe.probedAt,
    expiresAt: probe.expiresAt,
    error: probe.error,
    errorKind: probe.errorKind ?? null,
  };
}

export async function inventoryHostConfig(
  userId: string,
  host: HostRow,
  options: HostConfigInventoryOptions = {},
): Promise<HostConfigInventory> {
  const runtime = options.runtime ?? {};
  const validate = options.validate === true;
  const now = runtime.now ?? Date.now();
  const config = host.config;

  const fields: HostConfigInventoryField[] = Object.entries(FIELD_RULES).map(([field, rule]) => ({
    field,
    class: rule.class,
    kind: rule.kind,
    present: present(config, field),
  }));

  const unknownFields: HostConfigUnknownField[] = Object.keys(config)
    .filter((field) => FIELD_RULES[field] === undefined)
    .sort()
    .map((field) => ({
      field: field.slice(0, 80),
      valueType: valueTypeOf(config[field as keyof HostConfig]),
    }));

  // Default is fully passive: no stat, no SSH, no socket, no network.
  const pathReferences = validate
    ? await validatePaths(config, runtime)
    : PATH_RULES.map(([field, rule]) => unvalidatedPath(config, field, rule));

  const lookup =
    runtime.cachedProbe ??
    ((uid: string, hid: string, provider: ProviderId) =>
      latestProviderProbe(uid, hid, provider));
  const providerProbes = enabledHostProviders(config).map((provider) =>
    summarizeProbe(provider, lookup(userId, host.id, provider, now)),
  );

  return {
    hostId: host.id,
    kind: config.kind,
    configRevision: host.updatedAt,
    validate,
    generatedAt: now,
    fields,
    pathReferences,
    unknownFields,
    providerProbes,
  };
}
