import type { ProviderId } from "./contracts.js";
import type { HostRow } from "./db.js";
import { getHost } from "./db.js";
import { hostProviderEnabled } from "./hostProviderEnablement.js";
import { latestProviderProbe } from "./provider-probe.js";
import { connectionFor } from "./hub.js";
import { hostSupportsAcp } from "./providers/acp.js";
import type { ProfileSyncableFields } from "./profileContract.js";
import type { ProfileView } from "./profileStore.js";

/**
 * Runtime-profile application is deliberately separate from native file
 * writing. It only projects explicit ProfileV1 fields into a new Provider
 * session and never mutates ~/.codex, ~/.claude, or AGY settings.
 */

export type RuntimeFieldState = "supported" | "unsupported" | "unknown";

export interface RuntimeFieldCapability {
  field: "defaultModel" | "reasoningEffort" | "defaultPermission" | "defaultMode" | "systemPrompt" | "endpointBaseUrl" | "mcpServers";
  state: RuntimeFieldState;
  reason: string | null;
  verification: "provider-list" | "provider-managed" | "not-verifiable";
}

export interface RuntimeCapabilities {
  providerId: ProviderId;
  hostId: string;
  hostName: string;
  hostKind: HostRow["config"]["kind"];
  providerEnabled: boolean;
  runtimeStatus: string;
  version: string | null;
  fields: RuntimeFieldCapability[];
}

export interface RuntimeSessionInput {
  provider: ProviderId;
  model: string | null;
  effort: string | null;
  permission: "default" | "readonly" | "workspace" | "full";
  mode: string | null;
  systemPrompt: string | null;
  workspaceId: string | null;
}

export interface RuntimeApplyResult {
  hostId: string;
  capabilities: RuntimeCapabilities;
  sessionInput: RuntimeSessionInput;
  warnings: string[];
}

export class RuntimeProfileError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "RuntimeProfileError";
  }
}

const FIELD_ORDER: RuntimeFieldCapability["field"][] = [
  "defaultModel",
  "reasoningEffort",
  "defaultPermission",
  "defaultMode",
  "systemPrompt",
  "endpointBaseUrl",
  "mcpServers",
];

function descriptor(
  field: RuntimeFieldCapability["field"],
  state: RuntimeFieldState,
  reason: string | null,
  verification: RuntimeFieldCapability["verification"] = "not-verifiable",
): RuntimeFieldCapability {
  return { field, state, reason, verification };
}

export function runtimeCapabilities(
  userId: string,
  host: HostRow,
  providerId: ProviderId,
): RuntimeCapabilities {
  const enabled = hostProviderEnabled(host.config, providerId);
  const probe = latestProviderProbe(userId, host.id, providerId);
  const fields: RuntimeFieldCapability[] = [];
  if (!enabled) {
    for (const field of FIELD_ORDER) {
      fields.push(descriptor(field, "unsupported", "provider is disabled for this Host"));
    }
  } else if (providerId === "codex") {
    fields.push(
      descriptor("defaultModel", "supported", null, "provider-list"),
      descriptor("reasoningEffort", "supported", null, "provider-managed"),
      descriptor("defaultPermission", "supported", null, "provider-managed"),
      descriptor("defaultMode", "unsupported", "Codex thread creation has no verified plan-mode field"),
      descriptor("systemPrompt", "supported", null, "provider-managed"),
      descriptor("endpointBaseUrl", "unsupported", "endpoint base URL is a native config field"),
      descriptor("mcpServers", "unsupported", "MCP definitions are a native config field"),
    );
  } else if (providerId === "claude-code") {
    fields.push(
      descriptor("defaultModel", "supported", null, "provider-managed"),
      descriptor("reasoningEffort", "supported", null, "provider-managed"),
      descriptor("defaultPermission", "supported", null, "provider-managed"),
      descriptor("defaultMode", "unsupported", "Claude Code permission mode is represented by defaultPermission"),
      descriptor("systemPrompt", "unsupported", "Claude Code turn-resume has no verified system-prompt flag"),
      descriptor("endpointBaseUrl", "unsupported", "endpoint base URL is a native config field"),
      descriptor("mcpServers", "unsupported", "MCP definitions are a native config field"),
    );
  } else {
    const acpManaged = host.config.kind !== "agent" && hostSupportsAcp(host);
    fields.push(
      descriptor(
        "defaultModel",
        acpManaged ? "unsupported" : "supported",
        acpManaged ? "AGY ACP session/new does not accept a model override" : null,
        "provider-managed",
      ),
      descriptor(
        "reasoningEffort",
        acpManaged ? "unsupported" : "supported",
        acpManaged ? "AGY ACP session/new does not accept an effort override" : null,
        "provider-managed",
      ),
      descriptor("defaultPermission", "unsupported", "AGY manages permissions through its provider"),
      descriptor(
        "defaultMode",
        acpManaged ? "unsupported" : "supported",
        acpManaged ? "AGY ACP prompt activation does not accept a mode override" : null,
        "provider-managed",
      ),
      descriptor("systemPrompt", "unsupported", "AGY has no verified system-prompt field"),
      descriptor("endpointBaseUrl", "unsupported", "endpoint base URL is a native config field"),
      descriptor("mcpServers", "unsupported", "MCP definitions are not accepted by the AGY session adapter"),
    );
  }
  return {
    providerId,
    hostId: host.id,
    hostName: host.config.name,
    hostKind: host.config.kind,
    providerEnabled: enabled,
    runtimeStatus: String(probe?.availability ?? (host.config.enabled === false ? "disabled" : "unknown")),
    version: probe?.version ?? null,
    fields,
  };
}

function unsupportedField(
  capabilities: RuntimeCapabilities,
  field: RuntimeFieldCapability["field"],
): string | null {
  const found = capabilities.fields.find((item) => item.field === field);
  return found && found.state !== "supported" ? found.reason ?? `${field} is unsupported` : null;
}

function validateStringField(
  value: string | undefined,
  field: string,
  max: number,
): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new RuntimeProfileError(400, "profile_validation_failed", `${field} is invalid`);
  }
  return trimmed;
}

async function verifyCodexModel(
  userId: string,
  host: HostRow,
  model: string,
): Promise<void> {
  let connection;
  try {
    connection = connectionFor(userId, host);
    const result = await connection.request<{ data?: unknown[] }>(
      "model/list",
      { limit: 100, includeHidden: true },
      8_000,
    );
    const models = (result.data ?? []).map((entry) => {
      const record = (entry ?? {}) as Record<string, unknown>;
      return String(record.id ?? record.model ?? "");
    });
    if (models.length > 0 && !models.includes(model)) {
      throw new RuntimeProfileError(
        409,
        "runtime_model_unavailable",
        `model ${model} is not available on this Host`,
      );
    }
  } catch (error) {
    if (error instanceof RuntimeProfileError) throw error;
    throw new RuntimeProfileError(
      409,
      "runtime_provider_unavailable",
      "Codex model availability could not be verified on this Host",
    );
  }
}

function providerMatches(profile: ProfileView, providerId: ProviderId): void {
  if (profile.providerId !== providerId) {
    throw new RuntimeProfileError(
      400,
      "profile_provider_mismatch",
      "the selected Host provider does not match this Runtime Profile",
    );
  }
}

/**
 * Validate a Profile against one target Host and return the exact session
 * projection. No Provider write or native config write happens here.
 */
export async function applyRuntimeProfile(
  userId: string,
  profile: ProfileView,
  hostId: string,
  providerId: ProviderId,
  workspaceId: string | null = null,
): Promise<RuntimeApplyResult> {
  providerMatches(profile, providerId);
  const host = getHost(userId, hostId);
  if (!host) throw new RuntimeProfileError(404, "host_not_found", "host was not found");
  if (host.config.enabled === false) {
    throw new RuntimeProfileError(409, "host_disabled", "host is disabled");
  }
  if (!hostProviderEnabled(host.config, providerId)) {
    throw new RuntimeProfileError(409, "provider_disabled", "provider is disabled for this Host");
  }

  const capabilities = runtimeCapabilities(userId, host, providerId);
  const warnings: string[] = [];
  const values = profile.syncable;
  const model = validateStringField(values.defaultModel, "defaultModel", 200);
  const effort = validateStringField(values.reasoningEffort, "reasoningEffort", 40);
  const systemPrompt = validateStringField(values.systemPrompt, "systemPrompt", 8_000);
  const permission = values.defaultPermission ?? "default";
  const mode = values.defaultMode ?? null;

  if (model) {
    const unsupported = unsupportedField(capabilities, "defaultModel");
    if (unsupported) throw new RuntimeProfileError(409, "runtime_field_unsupported", unsupported);
    if (providerId === "codex") await verifyCodexModel(userId, host, model);
    else warnings.push("model availability is provider-managed and not independently verified");
  }
  if (effort) {
    const unsupported = unsupportedField(capabilities, "reasoningEffort");
    if (unsupported) throw new RuntimeProfileError(409, "runtime_field_unsupported", unsupported);
  }
  if (values.defaultPermission) {
    const unsupported = unsupportedField(capabilities, "defaultPermission");
    if (unsupported) throw new RuntimeProfileError(409, "runtime_field_unsupported", unsupported);
  }
  if (mode && mode !== "default") {
    const unsupported = unsupportedField(capabilities, "defaultMode");
    if (unsupported) throw new RuntimeProfileError(409, "runtime_field_unsupported", unsupported);
    if (providerId !== "agy") {
      throw new RuntimeProfileError(
        409,
        "runtime_field_unsupported",
        "non-default modes are only projected into AGY sessions",
      );
    }
  }
  if (systemPrompt) {
    const unsupported = unsupportedField(capabilities, "systemPrompt");
    if (unsupported) throw new RuntimeProfileError(409, "runtime_field_unsupported", unsupported);
  }
  if (values.endpointBaseUrl) {
    warnings.push("endpointBaseUrl is stored in the Profile but only a native config apply can use it");
  }
  if (values.mcpServers?.length) {
    warnings.push("mcpServers are stored in the Profile but only a native config apply can use them");
  }

  return {
    hostId: host.id,
    capabilities,
    sessionInput: {
      provider: providerId,
      model,
      effort,
      permission,
      mode: mode === "default" ? null : mode,
      systemPrompt,
      workspaceId,
    },
    warnings,
  };
}

export function runtimeProfileDiff(profile: ProfileView, capabilities: RuntimeCapabilities): Array<{
  field: string;
  value: string;
  state: RuntimeFieldState;
}> {
  const values = profile.syncable;
  const rows: Array<{ field: string; value: string; state: RuntimeFieldState }> = [];
  const push = (field: RuntimeFieldCapability["field"], value: string | undefined) => {
    if (!value) return;
    const cap = capabilities.fields.find((item) => item.field === field);
    rows.push({ field, value, state: cap?.state ?? "unknown" });
  };
  push("defaultModel", values.defaultModel);
  push("reasoningEffort", values.reasoningEffort);
  push("defaultPermission", values.defaultPermission);
  push("defaultMode", values.defaultMode);
  push("systemPrompt", values.systemPrompt);
  push("endpointBaseUrl", values.endpointBaseUrl);
  if (values.mcpServers?.length) push("mcpServers", values.mcpServers.map((item) => item.name).join(", "));
  return rows;
}
