import type { HostRow } from "../db.js";
import { hostProviderEnabled } from "../hostProviderEnablement.js";
import { latestProviderProbe } from "../provider-probe.js";

import { CliNativeConfigError, type CliNativeConfigProvider, type CliNativeProviderDescriptor } from "./types.js";

export const CLI_NATIVE_PROVIDERS: Record<CliNativeConfigProvider, CliNativeProviderDescriptor> = {
  codex: {
    provider: "codex",
    format: "toml",
    fields: [
      { path: "model", label: "Model", kind: "text", maxLength: 200 },
      { path: "model_provider", label: "Model provider", kind: "text", maxLength: 120 },
      {
        path: "model_reasoning_effort",
        label: "Reasoning effort",
        kind: "enum",
        choices: ["low", "medium", "high", "xhigh", "max"],
      },
      {
        path: "approval_policy",
        label: "Approval policy",
        kind: "enum",
        choices: ["untrusted", "on-failure", "on-request", "never"],
      },
      {
        path: "sandbox_mode",
        label: "Sandbox mode",
        kind: "enum",
        choices: ["read-only", "workspace-write", "danger-full-access"],
      },
    ],
  },
  "claude-code": {
    provider: "claude-code",
    format: "jsonc",
    fields: [
      { path: "model", label: "Model", kind: "text", maxLength: 200 },
      { path: "effort", label: "Effort", kind: "enum", choices: ["low", "medium", "high", "xhigh", "max"] },
      {
        path: "permissions.defaultMode",
        label: "Permission mode",
        kind: "enum",
        choices: ["default", "acceptEdits", "plan", "bypassPermissions"],
      },
    ],
  },
  agy: {
    provider: "agy",
    format: "jsonc",
    fields: [
      { path: "model", label: "Model", kind: "text", maxLength: 200 },
      { path: "effort", label: "Effort", kind: "enum", choices: ["low", "medium", "high", "xhigh", "max"] },
      { path: "mode", label: "Mode", kind: "enum", choices: ["accept-edits", "auto", "plan"] },
    ],
  },
};

export interface CliNativeLocation {
  provider: CliNativeConfigProvider;
  /** Fixed home expression passed to the Host adapter; never browser-controlled. */
  homePath: string;
  /** Fixed file name under the CLI home. */
  fileName: string;
  pathLabel: string;
}

export function nativeConfigLocation(
  host: HostRow,
  provider: CliNativeConfigProvider,
): CliNativeLocation {
  if (provider === "codex") {
    return {
      provider,
      homePath: host.config.codexHome?.trim() || "~/.codex",
      fileName: "config.toml",
      pathLabel: "~/.codex/config.toml",
    };
  }
  if (provider === "claude-code") {
    return {
      provider,
      homePath: host.config.claudeHome?.trim() || "~/.claude",
      fileName: "settings.json",
      pathLabel: "~/.claude/settings.json",
    };
  }
  return {
    provider,
    homePath: "~/.gemini/antigravity-cli",
    fileName: "settings.json",
    pathLabel: "~/.gemini/antigravity-cli/settings.json",
  };
}

export interface NativeConfigCapability {
  available: boolean;
  code: string | null;
  reason: string | null;
  version: string | null;
}

export function nativeConfigCapability(
  userId: string,
  host: HostRow,
  provider: CliNativeConfigProvider,
): NativeConfigCapability {
  if (host.config.kind !== "local" && host.config.kind !== "ssh") {
    return {
      available: false,
      code: "config_platform_unsupported",
      reason: "native config editing is available only on local and SSH Hosts",
      version: null,
    };
  }
  if (host.config.enabled === false) {
    return {
      available: false,
      code: "config_host_disabled",
      reason: "Host is disabled",
      version: null,
    };
  }
  if (!hostProviderEnabled(host.config, provider)) {
    return {
      available: false,
      code: "config_provider_disabled",
      reason: "Provider is disabled for this Host",
      version: null,
    };
  }
  const probe = latestProviderProbe(userId, host.id, provider);
  if (probe?.availability === "missing") {
    return {
      available: false,
      code: "config_cli_missing",
      reason: "Provider CLI was not observed on this Host",
      version: probe.version,
    };
  }
  if (probe?.availability === "unsupported") {
    return {
      available: false,
      code: "config_version_unsupported",
      reason: "Provider version does not expose a verified native config schema",
      version: probe.version,
    };
  }
  return { available: true, code: null, reason: null, version: probe?.version ?? null };
}

export function descriptorFor(provider: CliNativeConfigProvider): CliNativeProviderDescriptor {
  const descriptor = CLI_NATIVE_PROVIDERS[provider];
  if (!descriptor) {
    throw new CliNativeConfigError(400, "config_provider_unsupported", "provider is unsupported");
  }
  return descriptor;
}
