import { db, getProject, getUserSetting, setUserSetting } from "../db.js";
import { listPluginProjectGrants } from "../db/pluginProjectGrants.js";
import {
  discoverLocalPlugins,
  type DiscoverLocalPluginsOptions,
} from "./manifestDiscovery.js";
import {
  findPluginContractConflicts,
  requiredProjectPermissions,
} from "./projectAccess.js";
import { pluginManifestDigest } from "./projectGrantService.js";
import {
  DEFAULT_DISABLED_PLUGIN_IDS,
  PLUGIN_CAPABILITIES_V1,
  PLUGIN_CAPABILITIES_V2_ONLY,
  PLUGIN_ENTRY_SLOTS,
  PLUGIN_SCHEMA_V3,
  SUPPORTED_PLUGIN_SCHEMAS,
} from "./schema.js";
import { PLUGIN_PROJECT_CAPABILITIES } from "./projectExtensions.js";
import {
  installLocalPlugin,
  PluginStoreError,
  validatePluginPayload,
  type PluginStoreOptions,
} from "./store.js";
import type {
  PluginManifestSummary,
  PluginValidateResponse,
} from "./types.js";

export const PLUGIN_CONTROL_SCHEMA = "sovrel-plugin-control-v1" as const;
export const PLUGIN_ENABLEMENT_KEY = "plugins.enabled.v1";

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-_]{1,47}$/;
const MAX_ENABLEMENT_ENTRIES = 256;

export class PluginControlError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "PluginControlError";
  }
}

export interface PluginControlOptions {
  discoverOptions?: DiscoverLocalPluginsOptions;
  storeOptions?: PluginStoreOptions;
}

export interface PluginEnablementPreferences {
  preferences: Record<string, boolean>;
}

export interface PluginCapabilityDescriptor {
  id: string;
  manifestField: string;
  schema: "sovrel-plugin-v1" | "sovrel-plugin-v2" | "sovrel-plugin-v3";
  permission: string | null;
  contributionKind: string | null;
  projectScoped: boolean;
}

export interface PluginControlSnapshot {
  schemaVersion: typeof PLUGIN_CONTROL_SCHEMA;
  supportedSchemas: readonly string[];
  slots: readonly { id: string; description: string }[];
  capabilities: readonly PluginCapabilityDescriptor[];
  installed: readonly {
    id: string;
    namespace: string;
    schemaVersion: string;
    version: string;
    displayName: string;
    entrySlot: string;
    capabilities: readonly string[];
    permissions: readonly string[];
    requiredProjectPermissions: readonly string[];
    enabled: boolean;
    manifestDigest: string;
    contributionCounts: {
      promptTemplates: number;
      workflowPresets: number;
      statusWidgets: number;
      links: number;
      projectPages: number;
      taskFields: number;
      artifactTypes: number;
      projectQuickActions: number;
    };
  }[];
  authorization: {
    mode: "project-grant";
    projectId: string | null;
    grants: readonly {
      grantId: string;
      pluginId: string;
      namespace: string;
      permissions: readonly string[];
      status: string;
      grantedAt: number;
      revokedAt: number | null;
      revision: number;
    }[];
  };
  conflicts: ReturnType<typeof findPluginContractConflicts>;
  diagnostics: readonly { dirName: string; code: string; detail: string }[];
  scannedAt: number;
}

export interface PluginInstallPreview {
  schemaVersion: "sovrel-plugin-install-preview-v1";
  valid: boolean;
  canInstall: boolean;
  requiresOverwrite: boolean;
  code: string | null;
  digest: string | null;
  plugin: PluginManifestSummary | null;
  validation: PluginValidateResponse;
  conflicts: ReturnType<typeof findPluginContractConflicts>;
  existingPluginId: string | null;
}

function validPluginId(value: unknown): string | null {
  return typeof value === "string" && PLUGIN_ID_RE.test(value) ? value : null;
}

export function readPluginEnablement(userId: string): PluginEnablementPreferences {
  const raw = getUserSetting(userId, PLUGIN_ENABLEMENT_KEY);
  if (!raw) return { preferences: {} };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { preferences: {} };
    }
    const preferences: Record<string, boolean> = {};
    for (const [id, enabled] of Object.entries(parsed as Record<string, unknown>)) {
      if (PLUGIN_ID_RE.test(id) && typeof enabled === "boolean") preferences[id] = enabled;
      if (Object.keys(preferences).length >= MAX_ENABLEMENT_ENTRIES) break;
    }
    return { preferences };
  } catch {
    return { preferences: {} };
  }
}

export function pluginEnabled(
  preferences: Record<string, boolean>,
  pluginId: string,
): boolean {
  if (DEFAULT_DISABLED_PLUGIN_IDS.has(pluginId)) {
    return preferences[pluginId] === true;
  }
  return preferences[pluginId] !== false;
}

export function setPluginEnablement(
  userId: string,
  pluginId: string,
  enabled: boolean,
  options: PluginControlOptions = {},
): PluginEnablementPreferences {
  const id = validPluginId(pluginId);
  if (!id) {
    throw new PluginControlError(400, "invalid_plugin_id", "Plugin id is invalid");
  }
  const discovery = discoverLocalPlugins(options.discoverOptions);
  if (
    !discovery.plugins.some((plugin) => plugin.id === id) &&
    !DEFAULT_DISABLED_PLUGIN_IDS.has(id)
  ) {
    throw new PluginControlError(
      404,
      "plugin_not_found",
      `Plugin "${id}" is not installed`,
      { id },
    );
  }
  const current = readPluginEnablement(userId).preferences;
  current[id] = enabled;
  if (Object.keys(current).length > MAX_ENABLEMENT_ENTRIES) {
    throw new PluginControlError(
      409,
      "enablement_limit",
      `Plugin enablement exceeds ${MAX_ENABLEMENT_ENTRIES} entries`,
    );
  }
  setUserSetting(userId, PLUGIN_ENABLEMENT_KEY, JSON.stringify(current));
  return { preferences: current };
}

function capabilityDescriptors(): PluginCapabilityDescriptor[] {
  const v1: PluginCapabilityDescriptor[] = PLUGIN_CAPABILITIES_V1.map((id) => ({
      id,
      manifestField: id === "readonly-panel" ? "panelSummary" : id === "external-link" ? "externalUrl" : "quickAction",
      schema: "sovrel-plugin-v1",
      permission: null,
      contributionKind: null,
      projectScoped: false,
    }));
  const v2: PluginCapabilityDescriptor[] = PLUGIN_CAPABILITIES_V2_ONLY.map((id) => ({
      id,
      manifestField:
        id === "prompt-templates"
          ? "promptTemplates"
          : id === "workflow-presets"
            ? "workflowPresets"
            : id === "status-widgets"
              ? "statusWidgets"
              : "links",
      schema: "sovrel-plugin-v2",
      permission: null,
      contributionKind: null,
      projectScoped: false,
    }));
  const v3: PluginCapabilityDescriptor[] = PLUGIN_PROJECT_CAPABILITIES.map((id) => ({
      id,
      manifestField:
        id === "project-pages"
          ? "projectPages"
          : id === "task-fields"
            ? "taskFields"
            : id === "artifact-types"
              ? "artifactTypes"
              : "projectQuickActions",
      schema: PLUGIN_SCHEMA_V3,
      permission:
        id === "project-pages"
          ? "project.page.read"
          : id === "task-fields"
            ? "project.task-field.declare"
            : id === "artifact-types"
              ? "project.artifact-type.declare"
              : "project.quick-action.invoke",
      contributionKind:
        id === "project-pages"
          ? "project-page"
          : id === "task-fields"
            ? "task-field"
            : id === "artifact-types"
              ? "artifact-type"
              : "project-quick-action",
      projectScoped: true,
    }));
  return [...v1, ...v2, ...v3];
}

function contributionCounts(plugin: PluginManifestSummary): {
  promptTemplates: number;
  workflowPresets: number;
  statusWidgets: number;
  links: number;
  projectPages: number;
  taskFields: number;
  artifactTypes: number;
  projectQuickActions: number;
} {
  return {
    promptTemplates: plugin.promptTemplates.length,
    workflowPresets: plugin.workflowPresets.length,
    statusWidgets: plugin.statusWidgets.length,
    links: plugin.links.length,
    projectPages: plugin.projectPages.length,
    taskFields: plugin.taskFields.length,
    artifactTypes: plugin.artifactTypes.length,
    projectQuickActions: plugin.projectQuickActions.length,
  };
}

export function pluginControlSnapshot(
  userId: string,
  options: PluginControlOptions = {},
  projectId?: string,
): PluginControlSnapshot {
  const discovery = discoverLocalPlugins(options.discoverOptions);
  const preferences = readPluginEnablement(userId).preferences;
  let grants: ReturnType<typeof listPluginProjectGrants> = [];
  if (projectId) {
    if (!getProject(userId, projectId)) {
      throw new PluginControlError(404, "project_not_found", "Project not found");
    }
    grants = listPluginProjectGrants(db, userId, projectId);
  }
  return {
    schemaVersion: PLUGIN_CONTROL_SCHEMA,
    supportedSchemas: [...SUPPORTED_PLUGIN_SCHEMAS],
    slots: [
      {
        id: "extensions",
        description: "Extension canvas with installed plugins and the Manifest Studio.",
      },
      {
        id: "collab",
        description: "Read-only collaboration timeline and collab-slot status widgets.",
      },
    ],
    capabilities: capabilityDescriptors(),
    installed: discovery.plugins.map((plugin) => ({
      id: plugin.id,
      namespace: plugin.namespace,
      schemaVersion: plugin.schemaVersion,
      version: plugin.version,
      displayName: plugin.displayName,
      entrySlot: plugin.entrySlot,
      capabilities: [...plugin.capabilities],
      permissions: [...plugin.permissions],
      requiredProjectPermissions: requiredProjectPermissions(plugin),
      enabled: pluginEnabled(preferences, plugin.id),
      manifestDigest: pluginManifestDigest(plugin),
      contributionCounts: contributionCounts(plugin),
    })),
    authorization: {
      mode: "project-grant",
      projectId: projectId ?? null,
      grants: grants.map((grant) => ({
        grantId: grant.grantId,
        pluginId: grant.pluginId,
        namespace: grant.namespace,
        permissions: [...grant.permissions],
        status: grant.status,
        grantedAt: grant.grantedAt,
        revokedAt: grant.revokedAt,
        revision: grant.revision,
      })),
    },
    conflicts: findPluginContractConflicts(discovery.plugins),
    diagnostics: discovery.diagnostics.map((entry) => ({
      dirName: entry.dirName,
      code: entry.code,
      detail: entry.detail,
    })),
    scannedAt: discovery.scannedAt,
  };
}

export function previewPluginInstall(
  rawManifest: unknown,
  options: PluginControlOptions = {},
): PluginInstallPreview {
  const validation = validatePluginPayload(rawManifest);
  if (!validation.valid || !validation.plugin) {
    return {
      schemaVersion: "sovrel-plugin-install-preview-v1",
      valid: false,
      canInstall: false,
      requiresOverwrite: false,
      code: validation.errors[0]?.code ?? "invalid_manifest",
      digest: null,
      plugin: null,
      validation,
      conflicts: { namespaceConflicts: [], contributionConflicts: [] },
      existingPluginId: null,
    };
  }
  const plugin = validation.plugin;
  const discovery = discoverLocalPlugins(options.discoverOptions);
  const existing = discovery.plugins.find((entry) => entry.id === plugin.id);
  const conflicts = findPluginContractConflicts(discovery.plugins);
  const namespaceConflict = conflicts.namespaceConflicts.some(
    (entry) => entry.namespace === plugin.namespace,
  );
  const contributionIds = new Set([
    ...plugin.projectPages.map((entry) => entry.contributionId),
    ...plugin.taskFields.map((entry) => entry.contributionId),
    ...plugin.artifactTypes.map((entry) => entry.contributionId),
    ...plugin.projectQuickActions.map((entry) => entry.contributionId),
  ]);
  const contributionConflict = conflicts.contributionConflicts.some(
    (entry) => contributionIds.has(entry.contributionId),
  );
  const requiresOverwrite = Boolean(existing);
  const canInstall = !namespaceConflict && !contributionConflict;
  return {
    schemaVersion: "sovrel-plugin-install-preview-v1",
    valid: true,
    canInstall,
    requiresOverwrite,
    code:
      namespaceConflict
        ? "duplicate_namespace"
        : contributionConflict
          ? "duplicate_contribution_id"
          : requiresOverwrite
            ? "plugin_already_exists"
            : null,
    digest: pluginManifestDigest(plugin),
    plugin,
    validation,
    conflicts,
    existingPluginId: existing?.id ?? null,
  };
}

export function installPluginFromControl(
  rawManifest: unknown,
  input: {
    expectedDigest?: unknown;
    overwrite?: unknown;
    confirmed?: unknown;
  },
  options: PluginControlOptions = {},
): ReturnType<typeof installLocalPlugin> {
  const preview = previewPluginInstall(rawManifest, options);
  if (!preview.valid || !preview.plugin || !preview.digest) {
    throw new PluginControlError(
      400,
      preview.code ?? "invalid_manifest",
      "Plugin manifest failed validation",
      { validation: preview.validation },
    );
  }
  if (input.confirmed !== true) {
    throw new PluginControlError(
      409,
      "confirmation_required",
      "Install requires confirmed: true after preview",
    );
  }
  if (input.expectedDigest !== preview.digest) {
    throw new PluginControlError(
      409,
      "revision_conflict",
      "Manifest changed since preview; run preview-install again",
      { expectedDigest: preview.digest },
    );
  }
  if (input.overwrite !== undefined && typeof input.overwrite !== "boolean") {
    throw new PluginControlError(400, "validation_failed", "overwrite must be a boolean");
  }
  try {
    return installLocalPlugin(
      {
        manifest: rawManifest,
        overwrite: input.overwrite === true,
      },
      options.storeOptions ?? options.discoverOptions ?? {},
    );
  } catch (error) {
    if (error instanceof PluginStoreError) {
      throw new PluginControlError(error.status, error.code, error.message, error.extra);
    }
    throw error;
  }
}

