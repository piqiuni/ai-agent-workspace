import assert from "node:assert/strict";
import test from "node:test";
import { validatePluginManifest } from "../src/plugins/schema.js";
import {
  evaluateProjectPluginAccess,
  findPluginContractConflicts,
  requiredProjectPermissions,
  revokeProjectPluginGrant,
} from "../src/plugins/projectAccess.js";
import type { PluginProjectGrant } from "../src/plugins/types.js";

test("twenty declarative plugins retain independent authorization and reversible removal", () => {
  const plugins = Array.from({ length: 20 }, (_, index) => {
    const result = validatePluginManifest({
      schemaVersion: "sovrel-plugin-v3",
      id: `acceptance-${index}`, version: "1.0.0",
      displayName: `Acceptance ${index}`, description: "Isolated scale fixture.",
      entrySlot: "extensions",
      requires: { minHostApiVersion: "1.0.0",
        contracts: { "project-management": 2, "plugin-contributions": 3 } },
      capabilities: ["project-pages"], permissions: ["project.page.read"],
      projectPages: [{ id: "overview", title: "Overview", slot: "project-overview" }],
    });
    assert.ok(result.valid, JSON.stringify(result.errors));
    return result.plugin!;
  });
  assert.deepEqual(findPluginContractConflicts(plugins),
    { namespaceConflicts: [], contributionConflicts: [] });
  assert.equal(new Set(plugins.flatMap(plugin =>
    plugin.projectPages.map(page => page.contributionId))).size, 20);
  const grants: PluginProjectGrant[] = plugins.map(plugin => ({
    grantId: `grant-${plugin.id}`, projectId: "software", pluginId: plugin.id,
    namespace: plugin.namespace, permissions: requiredProjectPermissions(plugin),
    status: "active", grantedAt: 1, revokedAt: null, revision: 1,
  }));
  const available = (projectId: string, currentGrants = grants) => plugins.filter(plugin =>
    evaluateProjectPluginAccess(plugin, { projectId, grants: currentGrants,
      globalEnablement: { pluginId: plugin.id, enabled: true, updatedAt: 1 },
    }).available).length;
  assert.equal(available("software"), 20);
  assert.equal(available("research"), 0);
  for (let index = 0; index < grants.length; index++) {
    grants[index] = revokeProjectPluginGrant(grants[index]!, 2);
    assert.equal(available("software"), 19 - index);
    assert.equal(grants[index]!.revision, 2);
    assert.deepEqual(revokeProjectPluginGrant(grants[index]!, 3), grants[index]);
  }
  assert.equal(available("software", []), 0);
  assert.equal(findPluginContractConflicts([...plugins, plugins[0]!])
    .namespaceConflicts.length, 1);
});
