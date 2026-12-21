import crypto from "node:crypto";
import { inImmediateTransaction } from "../db/core.js";
import {
  findWorkspaceByCanonicalPath,
  getPathMappingForWorkspace,
  insertHost,
  insertWorkspaceIfMissing,
  listHosts,
  listWorkspaces,
  updateHost,
  type HostConfig,
  type HostRow,
} from "../db/hosts.js";
import { insertProject, listProjects } from "../db/projects.js";
import { dropConnection } from "../hub.js";
import { discoverLocalPlugins } from "../plugins/manifestDiscovery.js";
import {
  PluginStoreError,
  buildCanonicalManifest,
  installLocalPlugin,
  validatePluginPayload,
} from "../plugins/store.js";
import { clearProviderProbes } from "../provider-probe.js";
import { clearHostTelemetry } from "../telemetry.js";
import { validateUsageUserSettings } from "../usage/pricing.js";
import { getUsageSettings, saveUsageSettingsAndRecalculate } from "../usage/store.js";
import type { UsageBudgetLimit, UsageProviderId, UsageUserSettings } from "../usage/types.js";
import {
  findMatchingHost,
  normalizeHostNameKey,
  type VaultServiceOptions,
} from "./exportPreview.js";
import { canonicalJsonStringify, isPlainObject } from "./integrity.js";
import { parseAndVerifyVaultBundle, sanitizeHostConfigForVault } from "./schema.js";
import {
  VaultError,
  type VaultHostEntry,
  type VaultRestoreIssue,
  type VaultRestoreReport,
  type VaultRestoreRequest,
  type VaultRestoreSections,
} from "./types.js";
import { workspacePathIdentityKey } from "../workspacePathIdentity.js";

const ALLOWED_SECTION_KEYS = new Set<string>([
  "hosts",
  "usageSettings",
  "plugins",
  "workspaces",
]);

function isBroadRootCwd(cwd: string): boolean {
  const normalized = cwd.trim().replace(/\\/g, "/");
  if (normalized === "/") return true;
  if (/^[A-Za-z]:\/?$/.test(normalized)) return true;
  if (/^\/\/[^/]+\/[^/]+\/?$/.test(normalized)) return true;
  return false;
}

function buildRestoredHostConfig(
  entry: VaultHostEntry,
  existing: HostRow | null,
): HostConfig {
  const next: HostConfig = {
    name: entry.name,
    kind: entry.kind,
    ...entry.config,
    enabled: entry.config.enabled !== false,
  };
  if (existing) {
    // Strictly preserve local/sensitive/runtime fields already present on this machine.
    if (existing.config.sshKeyPath) next.sshKeyPath = existing.config.sshKeyPath;
    if (existing.config.sshKnownHostsPath) {
      next.sshKnownHostsPath = existing.config.sshKnownHostsPath;
    }
    if (existing.config.agentId) next.agentId = existing.config.agentId;
    if (existing.config.platform) next.platform = existing.config.platform;
    if (existing.config.caseSensitivity) next.caseSensitivity = existing.config.caseSensitivity;
    if (existing.config.homePath) next.homePath = existing.config.homePath;
  }
  return next;
}

function mergeUsageSettingsNonDestructive(
  current: UsageUserSettings,
  incoming: UsageUserSettings,
): UsageUserSettings {
  const pricingOverrides = { ...current.pricingOverrides };
  for (const [k, v] of Object.entries(incoming.pricingOverrides)) {
    if (!Object.prototype.hasOwnProperty.call(pricingOverrides, k)) {
      pricingOverrides[k] = v;
    }
  }
  const providerModes = { ...current.providerModes };
  for (const [k, v] of Object.entries(incoming.providerModes)) {
    const provider = k as UsageProviderId;
    if (!providerModes[provider] && v) providerModes[provider] = v;
  }
  const modelAliases = { ...current.modelAliases };
  for (const [k, v] of Object.entries(incoming.modelAliases)) {
    if (!Object.prototype.hasOwnProperty.call(modelAliases, k)) {
      modelAliases[k] = v;
    }
  }
  const byProvider: Partial<Record<UsageProviderId, UsageBudgetLimit>> = {
    ...current.budgets.byProvider,
  };
  for (const [k, v] of Object.entries(incoming.budgets.byProvider)) {
    const provider = k as UsageProviderId;
    if (!byProvider[provider] && v) byProvider[provider] = { ...v };
  }
  const globalBudget: UsageBudgetLimit = {
    monthlyUsdLimit: current.budgets.global.monthlyUsdLimit ?? incoming.budgets.global.monthlyUsdLimit,
    monthlyTokenLimit:
      current.budgets.global.monthlyTokenLimit ?? incoming.budgets.global.monthlyTokenLimit,
    warnThresholdPercent:
      current.budgets.global.monthlyUsdLimit !== null ||
      current.budgets.global.monthlyTokenLimit !== null
        ? current.budgets.global.warnThresholdPercent
        : incoming.budgets.global.warnThresholdPercent,
  };
  const merged: UsageUserSettings = {
    pricingOverrides,
    providerModes,
    budgets: { global: globalBudget, byProvider },
    remotePricingUrl: current.remotePricingUrl ?? incoming.remotePricingUrl,
    modelAliases,
    speedPanel: current.speedPanel,
  };
  const checked = validateUsageUserSettings(merged);
  return checked.ok ? checked.settings : current;
}

function normalizeRestoreSections(raw: unknown): Required<VaultRestoreSections> {
  if (raw === undefined) {
    return { hosts: true, usageSettings: true, plugins: true, workspaces: true };
  }
  if (!isPlainObject(raw)) {
    throw new VaultError(400, "invalid_request", '"sections" must be a JSON object');
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_SECTION_KEYS.has(key)) {
      throw new VaultError(400, "invalid_request", `Unknown restore section "${key}"`);
    }
    if (raw[key] !== undefined && typeof raw[key] !== "boolean") {
      throw new VaultError(400, "invalid_request", `sections.${key} must be a boolean`);
    }
  }
  const sections: Required<VaultRestoreSections> = {
    hosts: raw.hosts === true,
    usageSettings: raw.usageSettings === true,
    plugins: raw.plugins === true,
    workspaces: raw.workspaces === true,
  };
  if (
    !sections.hosts &&
    !sections.usageSettings &&
    !sections.plugins &&
    !sections.workspaces
  ) {
    throw new VaultError(400, "no_sections_selected", "Select at least one section to restore");
  }
  return sections;
}

export function restoreVaultBundle(
  userId: string,
  request: VaultRestoreRequest,
  options: VaultServiceOptions = {},
): VaultRestoreReport {
  if (
    request.overwriteExisting !== undefined &&
    typeof request.overwriteExisting !== "boolean"
  ) {
    throw new VaultError(400, "invalid_request", '"overwriteExisting" must be a boolean');
  }
  const overwriteExisting = request.overwriteExisting === true;
  const sections = normalizeRestoreSections(request.sections);
  const bundle = parseAndVerifyVaultBundle(request.bundle);
  const nowMs = options.now ? options.now() : Date.now();

  const restored = { hosts: 0, usageSettings: false, plugins: 0, workspaces: 0 };
  const skipped = { hosts: 0, usageSettings: false, plugins: 0, workspaces: 0 };
  const errors: VaultRestoreIssue[] = [];

  if (sections.hosts) {
    const updatedHostIds: string[] = [];
    const existingHosts = listHosts(userId);
    for (const entry of bundle.payload.hosts) {
      const existing = findMatchingHost(existingHosts, entry);
      if (!existing) {
        if (entry.kind === "agent") {
          skipped.hosts += 1;
          continue;
        }
        const created = insertHost(
          userId,
          crypto.randomUUID(),
          buildRestoredHostConfig(entry, null),
        );
        existingHosts.push(created);
        restored.hosts += 1;
        continue;
      }
      const existingSanitized = sanitizeHostConfigForVault(existing.config);
      if (canonicalJsonStringify(existingSanitized) === canonicalJsonStringify(entry)) {
        skipped.hosts += 1;
        continue;
      }
      if (!overwriteExisting) {
        skipped.hosts += 1;
        continue;
      }
      const updated = updateHost(userId, existing.id, buildRestoredHostConfig(entry, existing));
      if (updated) {
        const idx = existingHosts.findIndex((item) => item.id === existing.id);
        if (idx >= 0) existingHosts[idx] = updated;
        updatedHostIds.push(existing.id);
        restored.hosts += 1;
      } else {
        skipped.hosts += 1;
      }
    }
    for (const hostId of updatedHostIds) {
      dropConnection(userId, hostId);
      clearHostTelemetry(userId, hostId);
      clearProviderProbes(userId, hostId);
    }
  }

  if (sections.workspaces) {
    inImmediateTransaction(() => {
      const hosts = listHosts(userId);
      const hostByName = new Map(
        hosts.map((host) => [normalizeHostNameKey(host.config.name), host]),
      );
      const projects = listProjects(userId);
      const projectByName = new Map(
        projects.map((project) => [project.name.trim().toLowerCase(), project]),
      );
      const hostById = new Map(hosts.map((host) => [host.id, host] as const));
      const existingKeys = new Set<string>();
      for (const workspace of listWorkspaces(userId)) {
        const config = hostById.get(workspace.hostId)?.config;
        existingKeys.add(workspacePathIdentityKey(workspace.hostId, workspace.cwd, config));
        const mapping = getPathMappingForWorkspace(userId, workspace.id);
        if (mapping?.state === "verified" && mapping.hostRoot) {
          existingKeys.add(
            workspacePathIdentityKey(workspace.hostId, mapping.hostRoot, config),
          );
        }
      }

      for (const ws of bundle.payload.workspaces) {
        if (isBroadRootCwd(ws.cwd)) {
          errors.push({
            section: "workspaces",
            item: ws.cwd,
            code: "broad_root_rejected",
            message: "Filesystem root paths cannot be restored as workspaces",
          });
          continue;
        }
        const host = hostByName.get(normalizeHostNameKey(ws.hostName));
        if (!host) {
          errors.push({
            section: "workspaces",
            item: `${ws.name} (${ws.hostName})`,
            code: "host_not_found",
            message: `Host "${ws.hostName}" does not exist for this user`,
          });
          continue;
        }
        const key = workspacePathIdentityKey(host.id, ws.cwd, host.config);
        if (
          existingKeys.has(key) ||
          findWorkspaceByCanonicalPath(userId, host, ws.cwd)
        ) {
          skipped.workspaces += 1;
          continue;
        }
        const projectKey = ws.name.trim().toLowerCase();
        let project = projectByName.get(projectKey);
        if (!project) {
          project = insertProject(userId, crypto.randomUUID(), ws.name.trim());
          projectByName.set(projectKey, project);
        }
        const inserted = insertWorkspaceIfMissing({
          id: crypto.randomUUID(),
          userId,
          projectId: project.id,
          hostId: host.id,
          cwd: ws.cwd,
          branch: ws.branch,
          kind: ws.kind,
          parentWorkspaceId: null,
        });
        if (!inserted.created) {
          skipped.workspaces += 1;
          continue;
        }
        existingKeys.add(key);
        restored.workspaces += 1;
      }
    });
  }

  if (sections.usageSettings) {
    const current = getUsageSettings(userId).settings;
    const incoming = bundle.payload.usageSettings;
    if (canonicalJsonStringify(current) === canonicalJsonStringify(incoming)) {
      skipped.usageSettings = true;
    } else if (overwriteExisting) {
      saveUsageSettingsAndRecalculate(userId, incoming, nowMs);
      restored.usageSettings = true;
    } else {
      const merged = mergeUsageSettingsNonDestructive(current, incoming);
      if (canonicalJsonStringify(merged) === canonicalJsonStringify(current)) {
        skipped.usageSettings = true;
      } else {
        saveUsageSettingsAndRecalculate(userId, merged, nowMs);
        restored.usageSettings = true;
      }
    }
  }

  if (sections.plugins) {
    const installed = discoverLocalPlugins({ dataDir: options.dataDir }).plugins;
    const installedById = new Map(installed.map((plugin) => [plugin.id, plugin]));
    for (let i = 0; i < bundle.payload.plugins.length; i += 1) {
      const rawManifest = bundle.payload.plugins[i]!;
      const label =
        typeof rawManifest.id === "string" && rawManifest.id.trim()
          ? rawManifest.id.trim()
          : `plugins[${i}]`;
      const check = validatePluginPayload(rawManifest);
      if (!check.valid || !check.plugin) {
        errors.push({
          section: "plugins",
          item: label,
          code: check.errors[0]?.code ?? "invalid_manifest",
          message: check.errors[0]?.message ?? "Plugin manifest failed validation",
        });
        continue;
      }
      const existing = installedById.get(check.plugin.id);
      if (existing) {
        const same =
          canonicalJsonStringify(buildCanonicalManifest(existing)) ===
          canonicalJsonStringify(buildCanonicalManifest(check.plugin));
        if (same || !overwriteExisting) {
          skipped.plugins += 1;
          continue;
        }
      }
      try {
        const result = installLocalPlugin(
          { manifest: rawManifest, overwrite: overwriteExisting },
          { dataDir: options.dataDir },
        );
        installedById.set(result.plugin.id, result.plugin);
        restored.plugins += 1;
      } catch (error) {
        if (error instanceof PluginStoreError) {
          errors.push({
            section: "plugins",
            item: check.plugin.id,
            code: error.code,
            message: error.message,
          });
        } else {
          errors.push({
            section: "plugins",
            item: check.plugin.id,
            code: "plugin_restore_failed",
            message: "Unable to restore plugin manifest",
          });
        }
      }
    }
  }

  return {
    restored,
    skipped,
    errors,
    sha256: bundle.sha256,
    restoredAt: new Date(nowMs).toISOString(),
  };
}
