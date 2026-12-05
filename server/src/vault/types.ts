import type { UsageUserSettings } from "../usage/types.js";

export const VAULT_SCHEMA_VERSION = "sovrel-vault-v1" as const;
export const VAULT_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
export const VAULT_MAX_HOSTS = 256;
export const VAULT_MAX_PLUGINS = 64;
export const VAULT_MAX_WORKSPACES = 512;

export type VaultHostKind = "local" | "ssh" | "ws" | "agent";

export interface VaultSafeHostConfig {
  sshTarget?: string;
  sshPort?: number;
  codexSshTransport?: "proxy" | "managed-websocket";
  wsUrl?: string;
  codexHome?: string;
  codexBin?: string;
  claudeBin?: string;
  agyBin?: string;
  claudeHome?: string;
  proxySocket?: string;
  agentAlias?: string;
  providers?: string[];
  enabled?: boolean;
}

export interface VaultHostEntry {
  name: string;
  kind: VaultHostKind;
  config: VaultSafeHostConfig;
}

export interface VaultWorkspaceEntry {
  name: string;
  hostName: string;
  cwd: string;
  kind: "checkout" | "worktree";
  branch: string | null;
  description: string | null;
}

export interface VaultPayload {
  hosts: VaultHostEntry[];
  usageSettings: UsageUserSettings;
  plugins: Record<string, unknown>[];
  workspaces: VaultWorkspaceEntry[];
}

export interface VaultBundleV1 {
  schemaVersion: typeof VAULT_SCHEMA_VERSION;
  exportedAt: string;
  appVersion: string;
  sha256: string;
  payload: VaultPayload;
}

export interface VaultBundleCounts {
  hosts: number;
  usageOverrides: number;
  modelAliases: number;
  plugins: number;
  workspaces: number;
}

export interface VaultExportResponse {
  bundle: VaultBundleV1;
  counts: VaultBundleCounts;
}

export interface VaultPluginInvalidPreview {
  index: number;
  id: string | null;
  reason: string;
}

export interface VaultPreviewResponse {
  valid: true;
  schemaVersion: typeof VAULT_SCHEMA_VERSION;
  exportedAt: string;
  appVersion: string;
  sha256: string;
  hosts: {
    add: string[];
    update: string[];
    unchanged: string[];
  };
  usageSettings: {
    hasChanges: boolean;
  };
  plugins: {
    add: string[];
    update: string[];
    unchanged: string[];
    invalid: VaultPluginInvalidPreview[];
  };
  workspaces: {
    add: string[];
    unchanged: string[];
  };
}

export interface VaultRestoreSections {
  hosts?: boolean;
  usageSettings?: boolean;
  plugins?: boolean;
  workspaces?: boolean;
}

export interface VaultRestoreRequest {
  bundle: unknown;
  sections?: VaultRestoreSections;
  overwriteExisting?: boolean;
}

export type VaultSectionKey = "hosts" | "usageSettings" | "plugins" | "workspaces";

export interface VaultRestoreIssue {
  section: VaultSectionKey;
  item: string;
  code: string;
  message: string;
}

export interface VaultRestoreReport {
  restored: {
    hosts: number;
    usageSettings: boolean;
    plugins: number;
    workspaces: number;
  };
  skipped: {
    hosts: number;
    usageSettings: boolean;
    plugins: number;
    workspaces: number;
  };
  errors: VaultRestoreIssue[];
  sha256: string;
  restoredAt: string;
}

export type VaultErrorCode =
  | "invalid_request"
  | "payload_too_large"
  | "invalid_schema"
  | "integrity_mismatch"
  | "sensitive_data_rejected"
  | "no_sections_selected";

export class VaultError extends Error {
  readonly status: number;
  readonly code: VaultErrorCode;
  readonly extra: Record<string, unknown>;

  constructor(
    status: number,
    code: VaultErrorCode,
    message: string,
    extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "VaultError";
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}
