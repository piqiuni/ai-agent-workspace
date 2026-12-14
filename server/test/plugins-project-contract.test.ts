import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  MAX_PROJECT_PAGES,
  PLUGIN_HOST_API_VERSION,
  PLUGIN_SCHEMA_V3,
  PLUGIN_PROJECT_PERMISSIONS,
} from "../src/plugins/projectExtensions.js";
import {
  negotiatePluginCompatibility,
  negotiateVersionRequirements,
  PLUGIN_CONTRACT_VERSIONS,
} from "../src/plugins/pluginCompatibility.js";
import {
  evaluateProjectPluginAccess,
  findPluginContractConflicts,
  requiredProjectPermissions,
  revokeProjectPluginGrant,
} from "../src/plugins/projectAccess.js";
import {
  PLUGIN_SCHEMA_V1,
  PLUGIN_SCHEMA_V2,
  validatePluginManifest,
} from "../src/plugins/schema.js";
import {
  deleteLocalPlugin,
  validatePluginPayload,
} from "../src/plugins/store.js";
import { discoverLocalPlugins } from "../src/plugins/manifestDiscovery.js";
import type {
  PluginManifestSummary,
  PluginProjectGrant,
} from "../src/plugins/types.js";

function validV3Manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: PLUGIN_SCHEMA_V3,
    id: "project-ops",
    version: "1.0.0",
    displayName: "Project Ops",
    description: "Declarative project extension contract fixture.",
    entrySlot: "extensions",
    requires: {
      minHostApiVersion: PLUGIN_HOST_API_VERSION,
      contracts: {
        "project-management": PLUGIN_CONTRACT_VERSIONS["project-management"],
        "plugin-contributions": PLUGIN_CONTRACT_VERSIONS["plugin-contributions"],
      },
    },
    capabilities: [
      "project-pages",
      "task-fields",
      "artifact-types",
      "project-quick-actions",
    ],
    permissions: [...PLUGIN_PROJECT_PERMISSIONS],
    projectPages: [
      {
        id: "release-overview",
        title: "Release Overview",
        description: "Read-only release evidence summary.",
        slot: "project-overview",
      },
    ],
    taskFields: [
      {
        id: "risk-level",
        label: "Risk level",
        description: "Project-owned risk classification.",
        valueType: "enum",
        enumOptions: ["low", "medium", "high"],
      },
    ],
    artifactTypes: [
      {
        id: "test-report",
        title: "Test report",
        description: "A report artifact retained outside the plugin package.",
        acceptedLocatorKinds: ["file", "report"],
      },
    ],
    projectQuickActions: [
      {
        id: "open-project-tasks",
        label: "Open project tasks",
        action: "open-project-tasks",
      },
    ],
    ...overrides,
  };
}

function validPlugin(overrides: Record<string, unknown> = {}): PluginManifestSummary {
  const result = validatePluginManifest(validV3Manifest(overrides));
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  assert.ok(result.plugin);
  return result.plugin;
}

function activeGrant(
  plugin: PluginManifestSummary,
  projectId = "project-a",
  permissions = requiredProjectPermissions(plugin),
): PluginProjectGrant {
  return {
    grantId: `grant-${projectId}`,
    projectId,
    pluginId: plugin.id,
    namespace: plugin.namespace,
    permissions,
    status: "active",
    grantedAt: 1_700_000_000_000,
    revokedAt: null,
    revision: 1,
  };
}

test("legal v3 manifest locates all project contributions under the plugin namespace", () => {
  const plugin = validPlugin();
  assert.equal(plugin.schemaVersion, PLUGIN_SCHEMA_V3);
  assert.equal(plugin.namespace, "project-ops");
  assert.deepEqual(plugin.permissions, PLUGIN_PROJECT_PERMISSIONS);
  assert.deepEqual(plugin.projectPages.map((item) => item.contributionId), [
    "plugin:project-ops/project-page/release-overview",
  ]);
  assert.deepEqual(plugin.taskFields.map((item) => item.contributionId), [
    "plugin:project-ops/task-field/risk-level",
  ]);
  assert.deepEqual(plugin.artifactTypes.map((item) => item.contributionId), [
    "plugin:project-ops/artifact-type/test-report",
  ]);
  assert.deepEqual(plugin.projectQuickActions.map((item) => item.contributionId), [
    "plugin:project-ops/project-quick-action/open-project-tasks",
  ]);
  assert.deepEqual(requiredProjectPermissions(plugin), PLUGIN_PROJECT_PERMISSIONS);
  assert.deepEqual(plugin.promptTemplates, []);
  assert.deepEqual(plugin.workflowPresets, []);
});

test("v1 and v2 manifests remain fallback-compatible and expose empty v3 contracts", () => {
  const v1 = validatePluginManifest({
    schemaVersion: PLUGIN_SCHEMA_V1,
    id: "legacy-v1",
    version: "1.0.0",
    displayName: "Legacy V1",
    description: "Unchanged v1 manifest.",
    entrySlot: "extensions",
    capabilities: ["readonly-panel"],
    panelSummary: "Still readable.",
  });
  assert.equal(v1.valid, true);
  assert.equal(v1.plugin?.namespace, "legacy-v1");
  assert.equal(v1.plugin?.requires, null);
  assert.deepEqual(v1.plugin?.permissions, []);
  assert.deepEqual(v1.plugin?.projectPages, []);
  assert.deepEqual(v1.plugin?.taskFields, []);
  assert.deepEqual(v1.plugin?.artifactTypes, []);
  assert.deepEqual(v1.plugin?.projectQuickActions, []);

  const v2 = validatePluginManifest({
    schemaVersion: PLUGIN_SCHEMA_V2,
    id: "legacy-v2",
    version: "2.0.0",
    displayName: "Legacy V2",
    description: "Unchanged v2 manifest.",
    entrySlot: "extensions",
    capabilities: ["prompt-templates"],
    promptTemplates: [{ id: "review", title: "Review", prompt: "Review the diff." }],
  });
  assert.equal(v2.valid, true);
  assert.equal(v2.plugin?.namespace, "legacy-v2");
  assert.equal(negotiatePluginCompatibility(v2.plugin!).compatible, true);

  for (const [schemaVersion, code] of [
    [PLUGIN_SCHEMA_V1, "v3_feature_requires_v3_schema"],
    [PLUGIN_SCHEMA_V2, "v3_feature_requires_v3_schema"],
  ] as const) {
    const rejected = validatePluginManifest({
      schemaVersion,
      id: "old-with-project-field",
      version: "1.0.0",
      displayName: "Old schema",
      description: "Cannot claim v3 fields.",
      entrySlot: "extensions",
      capabilities: ["readonly-panel"],
      projectPages: [],
    });
    assert.equal(rejected.valid, false);
    assert.ok(rejected.errors.some((issue) => issue.code === code));
  }
});

test("version negotiation rejects incompatible host and contract requirements", () => {
  const tooNewHost = validatePluginManifest(
    validV3Manifest({
      requires: {
        minHostApiVersion: "2.0.0",
        contracts: { "project-management": 2 },
      },
    }),
  );
  assert.equal(tooNewHost.valid, false);
  assert.ok(tooNewHost.errors.some((issue) => issue.code === "host_version_incompatible"));

  const wrongContract = validatePluginManifest(
    validV3Manifest({
      requires: {
        minHostApiVersion: "1.0.0",
        contracts: { "project-management": 99 },
      },
    }),
  );
  assert.equal(wrongContract.valid, false);
  assert.ok(wrongContract.errors.some((issue) => issue.code === "contract_version_incompatible"));

  const unknownContract = validatePluginManifest(
    validV3Manifest({
      requires: {
        minHostApiVersion: "1.0.0",
        contracts: { "mcp-server": 1 },
      },
    }),
  );
  assert.equal(unknownContract.valid, false);
  assert.ok(unknownContract.errors.some((issue) => issue.code === "unknown_contract"));

  const plugin = validPlugin();
  const incompatible = negotiatePluginCompatibility(plugin, { hostApiVersion: "0.9.0" });
  assert.equal(incompatible.compatible, false);
  assert.ok(incompatible.issues.some((issue) => issue.code === "host_version_incompatible"));

  const prereleaseHost = negotiatePluginCompatibility(plugin, {
    hostApiVersion: "1.0.0-beta",
  });
  assert.equal(prereleaseHost.compatible, false);
  assert.ok(prereleaseHost.issues.some((issue) => issue.code === "host_version_incompatible"));

  const prereleaseRequirement = {
    minHostApiVersion: "1.0.0-beta.2",
    contracts: plugin.requires!.contracts,
  };
  assert.equal(
    negotiateVersionRequirements(prereleaseRequirement, { hostApiVersion: "1.0.0-beta.10" })
      .compatible,
    true,
  );
  assert.equal(
    negotiateVersionRequirements(prereleaseRequirement, { hostApiVersion: "1.0.0-beta.1" })
      .compatible,
    false,
  );
});

test("unknown fields, permissions, capabilities, duplicate ids, and array limits fail closed", () => {
  const unknownTop = validatePluginManifest(validV3Manifest({ entryScript: "./plugin.js" }));
  assert.equal(unknownTop.valid, false);
  assert.ok(unknownTop.errors.some((issue) => issue.code === "unknown_field"));

  const unknownPermission = validatePluginManifest({
    ...validV3Manifest(),
    permissions: [...PLUGIN_PROJECT_PERMISSIONS.slice(0, -1), "project.write"],
  });
  assert.equal(unknownPermission.valid, false);
  assert.ok(unknownPermission.errors.some((issue) => issue.code === "unknown_permission"));

  const unknownCapability = validatePluginManifest({
    ...validV3Manifest(),
    capabilities: ["project-pages", "network-fetch"],
  });
  assert.equal(unknownCapability.valid, false);
  assert.ok(unknownCapability.errors.some((issue) => issue.code === "unknown_capability"));

  const duplicateFieldId = validatePluginManifest({
    ...validV3Manifest(),
    taskFields: [
      { id: "risk", label: "Risk", valueType: "text" },
      { id: "risk", label: "Risk again", valueType: "text" },
    ],
  });
  assert.equal(duplicateFieldId.valid, false);
  assert.ok(duplicateFieldId.errors.some((issue) => issue.code === "invalid_task_fields"));

  const tooManyPages = validatePluginManifest({
    ...validV3Manifest(),
    projectPages: Array.from({ length: MAX_PROJECT_PAGES + 1 }, (_, index) => ({
      id: `page-${index}`,
      title: `Page ${index}`,
      slot: "project-overview",
    })),
  });
  assert.equal(tooManyPages.valid, false);
  assert.ok(tooManyPages.errors.some((issue) => issue.code === "invalid_project_pages"));

  const oversized = validatePluginPayload(
    validV3Manifest({ description: "x".repeat(17 * 1024) }),
  );
  assert.equal(oversized.valid, false);
  assert.equal(oversized.errors[0]?.code, "manifest_too_large");
});

test("missing permission and missing project grant deny access independently from global enablement", () => {
  const missingPermission = validatePluginManifest({
    ...validV3Manifest(),
    permissions: PLUGIN_PROJECT_PERMISSIONS.slice(1),
  });
  assert.equal(missingPermission.valid, false);
  assert.ok(missingPermission.errors.some((issue) => issue.code === "missing_permission"));

  const plugin = validPlugin();
  const noGrant = evaluateProjectPluginAccess(plugin, {
    projectId: "project-a",
    globalEnablement: { pluginId: plugin.id, enabled: true },
    grants: [],
  });
  assert.equal(noGrant.available, false);
  assert.equal(noGrant.reason, "project_grant_missing");
  assert.equal(noGrant.globalEnabled, true);
  assert.equal(noGrant.projectAuthorized, false);

  const globallyDisabled = evaluateProjectPluginAccess(plugin, {
    projectId: "project-a",
    globalEnablement: { pluginId: plugin.id, enabled: false },
    grants: [activeGrant(plugin)],
  });
  assert.equal(globallyDisabled.available, false);
  assert.equal(globallyDisabled.reason, "globally_disabled");
  assert.equal(globallyDisabled.projectAuthorized, true);

  const otherProject = evaluateProjectPluginAccess(plugin, {
    projectId: "project-b",
    globalEnablement: { pluginId: plugin.id, enabled: true },
    grants: [activeGrant(plugin, "project-a")],
  });
  assert.equal(otherProject.available, false);
  assert.equal(otherProject.reason, "project_grant_missing");

  const partialGrant = evaluateProjectPluginAccess(plugin, {
    projectId: "project-a",
    globalEnablement: { pluginId: plugin.id, enabled: true },
    grants: [activeGrant(plugin, "project-a", ["project.page.read"])],
  });
  assert.equal(partialGrant.available, false);
  assert.equal(partialGrant.reason, "permission_denied");
  assert.deepEqual(partialGrant.missingPermissions, PLUGIN_PROJECT_PERMISSIONS.slice(1));

  const allowed = evaluateProjectPluginAccess(plugin, {
    projectId: "project-a",
    globalEnablement: { pluginId: plugin.id, enabled: true },
    grants: [activeGrant(plugin)],
  });
  assert.equal(allowed.available, true);
  assert.equal(allowed.reason, "available");

  const conflicting = evaluateProjectPluginAccess(plugin, {
    projectId: "project-a",
    globalEnablement: { pluginId: plugin.id, enabled: true },
    grants: [activeGrant(plugin), activeGrant(plugin, "project-a")],
  });
  assert.equal(conflicting.available, false);
  assert.equal(conflicting.reason, "project_grant_conflict");
});

test("revocation is immediate, retains grants and source data, and disabling preserves raw fields", () => {
  const plugin = validPlugin();
  const manifestSnapshot = structuredClone(plugin);
  const projectFieldData = {
    "plugin:project-ops/task-field/risk-level": { value: "high" },
  };
  const dataSnapshot = structuredClone(projectFieldData);
  const grant = activeGrant(plugin);
  const revoked = revokeProjectPluginGrant(grant, 1_700_000_000_123);

  assert.deepEqual(plugin, manifestSnapshot);
  assert.deepEqual(projectFieldData, dataSnapshot);
  assert.equal(grant.status, "active");
  assert.equal(revoked.status, "revoked");
  assert.equal(revoked.revokedAt, 1_700_000_000_123);
  assert.equal(revoked.revision, grant.revision + 1);

  const denied = evaluateProjectPluginAccess(plugin, {
    projectId: "project-a",
    globalEnablement: { pluginId: plugin.id, enabled: true },
    grants: [revoked],
  });
  assert.equal(denied.available, false);
  assert.equal(denied.reason, "project_grant_revoked");
  assert.equal(denied.projectAuthorized, false);

  const disabled = evaluateProjectPluginAccess(plugin, {
    projectId: "project-a",
    globalEnablement: { pluginId: plugin.id, enabled: false },
    grants: [grant],
  });
  assert.equal(disabled.available, false);
  assert.equal(plugin.taskFields[0]?.id, "risk-level");
  assert.match(plugin.taskFields[0]?.contributionId ?? "", /risk-level$/);
  assert.deepEqual(projectFieldData, dataSnapshot);
});

test("duplicate namespace and contribution ids are locatable while same names in other namespaces coexist", () => {
  const plugin = validPlugin();
  const duplicate = structuredClone(plugin);
  duplicate.dirName = "project-ops-copy";
  const sameNamespace = findPluginContractConflicts([plugin, duplicate]);
  assert.equal(sameNamespace.namespaceConflicts[0]?.code, "duplicate_namespace");
  assert.deepEqual(sameNamespace.namespaceConflicts.map((item) => item.namespace), ["project-ops"]);
  assert.ok(
    sameNamespace.contributionConflicts.some(
      (item) =>
        item.code === "duplicate_contribution_id" &&
        item.contributionId === "plugin:project-ops/task-field/risk-level" &&
        item.pluginIds.length === 2,
    ),
  );

  const otherNamespace = structuredClone(plugin);
  otherNamespace.id = "project-ops-two";
  otherNamespace.namespace = "project-ops-two";
  otherNamespace.projectPages = otherNamespace.projectPages.map((item) => ({
    ...item,
    contributionId: "plugin:project-ops-two/project-page/release-overview",
  }));
  otherNamespace.taskFields = otherNamespace.taskFields.map((item) => ({
    ...item,
    contributionId: "plugin:project-ops-two/task-field/risk-level",
  }));
  otherNamespace.artifactTypes = otherNamespace.artifactTypes.map((item) => ({
    ...item,
    contributionId: "plugin:project-ops-two/artifact-type/test-report",
  }));
  otherNamespace.projectQuickActions = otherNamespace.projectQuickActions.map((item) => ({
    ...item,
    contributionId: "plugin:project-ops-two/project-quick-action/open-project-tasks",
  }));
  const distinct = findPluginContractConflicts([plugin, otherNamespace]);
  assert.deepEqual(distinct.namespaceConflicts, []);
  assert.deepEqual(distinct.contributionConflicts, []);
  assert.notEqual(
    plugin.taskFields[0]?.contributionId,
    otherNamespace.taskFields[0]?.contributionId,
  );
});

test("uninstall removes only the plugin package and leaves project data and normalized fields readable", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-plugin-project-contract-"));
  const pluginsRoot = path.join(root, "plugins");
  const pluginDir = path.join(pluginsRoot, "project-ops");
  fs.mkdirSync(pluginDir, { recursive: true });
  const manifest = validV3Manifest();
  fs.writeFileSync(path.join(pluginDir, "plugin.json"), JSON.stringify(manifest, null, 2), "utf8");
  const projectDataPath = path.join(root, "project-data.json");
  const projectData = {
    "plugin:project-ops/task-field/risk-level": { value: "high" },
  };
  fs.writeFileSync(projectDataPath, JSON.stringify(projectData, null, 2), "utf8");

  const plugin = validPlugin();
  const discovery = discoverLocalPlugins({ dataDir: root });
  assert.equal(discovery.plugins.length, 1);
  assert.equal(discovery.plugins[0]?.schemaVersion, PLUGIN_SCHEMA_V3);
  assert.equal(discovery.plugins[0]?.namespace, "project-ops");
  assert.equal(
    discovery.plugins[0]?.taskFields[0]?.contributionId,
    "plugin:project-ops/task-field/risk-level",
  );
  deleteLocalPlugin("project-ops", { dataDir: root });
  assert.equal(fs.existsSync(pluginDir), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(projectDataPath, "utf8")), projectData);
  assert.equal(plugin.taskFields[0]?.contributionId, "plugin:project-ops/task-field/risk-level");
  assert.equal(plugin.projectPages[0]?.title, "Release Overview");
  fs.rmSync(root, { recursive: true, force: true });
});
