import path from "node:path";
import { listHosts, listWorkspaces, type HostRow } from "../db/hosts.js";
import { listProjects } from "../db/projects.js";
import { discoverLocalPlugins } from "../plugins/manifestDiscovery.js";
import { buildCanonicalManifest, validatePluginPayload } from "../plugins/store.js";
import { productVersion } from "../productVersion.js";
import { getUsageSettings } from "../usage/store.js";
import {
  assertNoSensitiveData,
  canonicalJsonStringify,
  computePayloadSha256,
} from "./integrity.js";
import { parseAndVerifyVaultBundle, sanitizeHostConfigForVault } from "./schema.js";
import {
  VAULT_SCHEMA_VERSION,
  type VaultBundleV1,
  type VaultExportResponse,
  type VaultHostEntry,
  type VaultPayload,
  type VaultPluginInvalidPreview,
  type VaultPreviewResponse,
  type VaultWorkspaceEntry,
} from "./types.js";

export interface VaultServiceOptions {
  dataDir?: string;
  now?: () => number;
}

export function normalizeHostNameKey(name: string): string {
  return name.trim().toLowerCase();
}

export function normalizeWorkspaceCwd(cwd: string): string {
  const normalized = cwd.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//")
    ? normalized.toLowerCase()
    : normalized;
}

export function findMatchingHost(hosts: HostRow[], entry: VaultHostEntry): HostRow | null {
  const key = normalizeHostNameKey(entry.name);
  const candidates = hosts.filter((item) => normalizeHostNameKey(item.config.name) === key);
  if (candidates.length === 0) return null;
  return candidates.find((item) => item.config.kind === entry.kind) ?? candidates[0] ?? null;
}

function defaultWorkspaceName(cwd: string): string {
  const clean = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  const base = path.posix.basename(clean);
  return (base && base !== "." && base !== ".." ? base : "Workspace").slice(0, 100);
}

export function exportVaultBundle(
  userId: string,
  options: VaultServiceOptions = {},
): VaultExportResponse {
  const nowMs = options.now ? options.now() : Date.now();
  const userHosts = listHosts(userId);
  const hostNameById = new Map(userHosts.map((host) => [host.id, host.config.name]));

  const hosts = userHosts
    .map((host) => sanitizeHostConfigForVault(host.config))
    .sort((a, b) =>
      a.name !== b.name ? a.name.localeCompare(b.name) : a.kind.localeCompare(b.kind),
    );

  const usageSettings = getUsageSettings(userId).settings;
  const discovered = discoverLocalPlugins({ dataDir: options.dataDir, now: nowMs });
  const plugins = discovered.plugins.map((summary) => buildCanonicalManifest(summary));

  const projectById = new Map(listProjects(userId).map((project) => [project.id, project.name]));
  const workspaces: VaultWorkspaceEntry[] = [];
  for (const ws of listWorkspaces(userId)) {
    const hostName = hostNameById.get(ws.hostId);
    if (!hostName) continue;
    const projectName = ws.projectId ? projectById.get(ws.projectId) : undefined;
    workspaces.push({
      name: (projectName ?? defaultWorkspaceName(ws.cwd)).slice(0, 100),
      hostName,
      cwd: ws.cwd,
      kind: ws.kind,
      branch: ws.branch ?? null,
      description: null,
    });
  }
  workspaces.sort((a, b) =>
    a.hostName !== b.hostName ? a.hostName.localeCompare(b.hostName) : a.cwd.localeCompare(b.cwd),
  );

  const payload: VaultPayload = { hosts, usageSettings, plugins, workspaces };
  const sha256 = computePayloadSha256(payload);
  const bundle: VaultBundleV1 = {
    schemaVersion: VAULT_SCHEMA_VERSION,
    exportedAt: new Date(nowMs).toISOString(),
    appVersion: productVersion(),
    sha256,
    payload,
  };

  assertNoSensitiveData(bundle);

  return {
    bundle,
    counts: {
      hosts: hosts.length,
      usageOverrides: Object.keys(usageSettings.pricingOverrides).length,
      modelAliases: Object.keys(usageSettings.modelAliases).length,
      plugins: plugins.length,
      workspaces: workspaces.length,
    },
  };
}

export function previewVaultRestore(
  userId: string,
  rawBundle: unknown,
  options: VaultServiceOptions = {},
): VaultPreviewResponse {
  const bundle = parseAndVerifyVaultBundle(rawBundle);

  const existingHosts = listHosts(userId);
  const hostsAdd: string[] = [];
  const hostsUpdate: string[] = [];
  const hostsUnchanged: string[] = [];
  for (const entry of bundle.payload.hosts) {
    const existing = findMatchingHost(existingHosts, entry);
    if (!existing) {
      hostsAdd.push(entry.name);
      continue;
    }
    const existingSanitized = sanitizeHostConfigForVault(existing.config);
    if (canonicalJsonStringify(existingSanitized) === canonicalJsonStringify(entry)) {
      hostsUnchanged.push(entry.name);
    } else {
      hostsUpdate.push(entry.name);
    }
  }

  const currentUsage = getUsageSettings(userId).settings;
  const usageHasChanges =
    canonicalJsonStringify(currentUsage) !== canonicalJsonStringify(bundle.payload.usageSettings);

  const installedPlugins = discoverLocalPlugins({ dataDir: options.dataDir }).plugins;
  const installedById = new Map(installedPlugins.map((plugin) => [plugin.id, plugin]));
  const pluginsAdd: string[] = [];
  const pluginsUpdate: string[] = [];
  const pluginsUnchanged: string[] = [];
  const pluginsInvalid: VaultPluginInvalidPreview[] = [];
  for (let i = 0; i < bundle.payload.plugins.length; i += 1) {
    const rawManifest = bundle.payload.plugins[i]!;
    const check = validatePluginPayload(rawManifest);
    if (!check.valid || !check.plugin) {
      pluginsInvalid.push({
        index: i,
        id: typeof rawManifest.id === "string" ? rawManifest.id : null,
        reason: check.errors[0]?.message ?? "Plugin manifest failed validation",
      });
      continue;
    }
    const existing = installedById.get(check.plugin.id);
    if (!existing) {
      pluginsAdd.push(check.plugin.id);
      continue;
    }
    const existingCanonical = canonicalJsonStringify(buildCanonicalManifest(existing));
    const incomingCanonical = canonicalJsonStringify(buildCanonicalManifest(check.plugin));
    if (existingCanonical === incomingCanonical) {
      pluginsUnchanged.push(check.plugin.id);
    } else {
      pluginsUpdate.push(check.plugin.id);
    }
  }

  const hostNameById = new Map(
    existingHosts.map((host) => [host.id, normalizeHostNameKey(host.config.name)]),
  );
  const existingWorkspaceKeys = new Set<string>();
  for (const ws of listWorkspaces(userId)) {
    const hostKey = hostNameById.get(ws.hostId);
    if (!hostKey) continue;
    existingWorkspaceKeys.add(`${hostKey}\0${normalizeWorkspaceCwd(ws.cwd)}`);
  }
  const workspacesAdd: string[] = [];
  const workspacesUnchanged: string[] = [];
  for (const ws of bundle.payload.workspaces) {
    const key = `${normalizeHostNameKey(ws.hostName)}\0${normalizeWorkspaceCwd(ws.cwd)}`;
    const label = `${ws.name} (${ws.hostName}: ${ws.cwd})`;
    if (existingWorkspaceKeys.has(key)) {
      workspacesUnchanged.push(label);
    } else {
      workspacesAdd.push(label);
    }
  }

  return {
    valid: true,
    schemaVersion: bundle.schemaVersion,
    exportedAt: bundle.exportedAt,
    appVersion: bundle.appVersion,
    sha256: bundle.sha256,
    hosts: { add: hostsAdd, update: hostsUpdate, unchanged: hostsUnchanged },
    usageSettings: { hasChanges: usageHasChanges },
    plugins: {
      add: pluginsAdd,
      update: pluginsUpdate,
      unchanged: pluginsUnchanged,
      invalid: pluginsInvalid,
    },
    workspaces: { add: workspacesAdd, unchanged: workspacesUnchanged },
  };
}
