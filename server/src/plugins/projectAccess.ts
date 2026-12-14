import type {
  PluginManifestSummary,
  PluginGlobalEnablement,
  PluginProjectAccessDecision,
  PluginProjectAccessReason,
  PluginProjectGrant,
  PluginProjectPermission,
} from "./types.js";
import {
  negotiatePluginCompatibility,
  type PluginCompatibilityContext,
} from "./pluginCompatibility.ts";

export interface PluginNamespaceConflict {
  code: "duplicate_namespace";
  namespace: string;
  pluginIds: string[];
  dirNames: string[];
}

export interface PluginContributionConflict {
  code: "duplicate_contribution_id";
  contributionId: string;
  pluginIds: string[];
}

export interface PluginContractConflicts {
  namespaceConflicts: PluginNamespaceConflict[];
  contributionConflicts: PluginContributionConflict[];
}

export interface PluginProjectAccessOptions extends PluginCompatibilityContext {
  projectId: string;
  globalEnablement: PluginGlobalEnablement | null;
  grants: readonly PluginProjectGrant[];
}

export function requiredProjectPermissions(
  plugin: PluginManifestSummary,
): PluginProjectPermission[] {
  const permissions: PluginProjectPermission[] = [];
  if (plugin.projectPages.length > 0) permissions.push("project.page.read");
  if (plugin.taskFields.length > 0) permissions.push("project.task-field.declare");
  if (plugin.artifactTypes.length > 0) permissions.push("project.artifact-type.declare");
  if (plugin.projectQuickActions.length > 0) permissions.push("project.quick-action.invoke");
  return permissions;
}

export function revokeProjectPluginGrant(
  grant: PluginProjectGrant,
  revokedAt = Date.now(),
): PluginProjectGrant {
  if (grant.status === "revoked") return { ...grant };
  return {
    ...grant,
    status: "revoked",
    revokedAt,
    revision: grant.revision + 1,
  };
}

export function evaluateProjectPluginAccess(
  plugin: PluginManifestSummary,
  options: PluginProjectAccessOptions,
): PluginProjectAccessDecision {
  const requiredPermissions = requiredProjectPermissions(plugin);
  const compatibility = negotiatePluginCompatibility(plugin, options);
  const globalEnabled =
    options.globalEnablement !== null &&
    options.globalEnablement.pluginId === plugin.id &&
    options.globalEnablement.enabled;
  const projectGrants = options.grants.filter(
    (grant) =>
      grant.projectId === options.projectId &&
      grant.pluginId === plugin.id &&
      grant.namespace === plugin.namespace,
  );
  const activeGrants = projectGrants.filter((grant) => grant.status === "active");
  const revokedGrants = projectGrants.filter((grant) => grant.status === "revoked");

  let reason: PluginProjectAccessReason = "available";
  let grantId: string | null = null;
  let missingPermissions: PluginProjectPermission[] = [];
  const soleActiveGrant = activeGrants.length === 1 ? activeGrants[0]! : null;
  const projectAuthorized = soleActiveGrant !== null;
  if (soleActiveGrant) {
    grantId = soleActiveGrant.grantId;
    missingPermissions = requiredPermissions.filter(
      (permission) => !soleActiveGrant.permissions.includes(permission),
    );
  }

  if (!compatibility.compatible) {
    reason = "incompatible";
  } else if (!globalEnabled) {
    reason = "globally_disabled";
  } else if (activeGrants.length > 1) {
    reason = "project_grant_conflict";
  } else if (activeGrants.length === 0) {
    reason = revokedGrants.length > 0 ? "project_grant_revoked" : "project_grant_missing";
  } else {
    if (missingPermissions.length > 0) reason = "permission_denied";
  }

  return {
    available: reason === "available",
    projectId: options.projectId,
    pluginId: plugin.id,
    namespace: plugin.namespace,
    globalEnabled,
    projectAuthorized,
    grantId,
    reason,
    requiredPermissions,
    missingPermissions,
    compatibility,
  };
}

export function findPluginContractConflicts(
  plugins: readonly PluginManifestSummary[],
): PluginContractConflicts {
  const byNamespace = new Map<string, PluginManifestSummary[]>();
  const byContribution = new Map<string, PluginManifestSummary[]>();

  for (const plugin of plugins) {
    byNamespace.set(plugin.namespace, [...(byNamespace.get(plugin.namespace) ?? []), plugin]);
    const contributions = [
      ...plugin.projectPages,
      ...plugin.taskFields,
      ...plugin.artifactTypes,
      ...plugin.projectQuickActions,
    ];
    for (const contribution of contributions) {
      const id = contribution.contributionId;
      byContribution.set(id, [...(byContribution.get(id) ?? []), plugin]);
    }
  }

  const namespaceConflicts: PluginNamespaceConflict[] = [];
  for (const [namespace, group] of byNamespace) {
    if (group.length > 1) {
      namespaceConflicts.push({
        code: "duplicate_namespace",
        namespace,
        pluginIds: group.map((plugin) => plugin.id),
        dirNames: group.map((plugin) => plugin.dirName),
      });
    }
  }

  const contributionConflicts: PluginContributionConflict[] = [];
  for (const [contributionId, group] of byContribution) {
    if (group.length > 1) {
      contributionConflicts.push({
        code: "duplicate_contribution_id",
        contributionId,
        pluginIds: group.map((plugin) => plugin.id),
      });
    }
  }

  namespaceConflicts.sort((a, b) => a.namespace.localeCompare(b.namespace));
  contributionConflicts.sort((a, b) => a.contributionId.localeCompare(b.contributionId));
  return { namespaceConflicts, contributionConflicts };
}
