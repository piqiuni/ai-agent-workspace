import type { PluginManifestSummary } from '../../../server/src/plugins/types';
import type { StoredPluginProjectGrant } from '../../../server/src/db/pluginProjectGrants';
import { evaluateProjectPluginAccess, findPluginContractConflicts } from '../../../server/src/plugins/projectAccess';
import { isPluginEnabled, type PluginEnabledPrefs } from './pluginPrefs';

export interface ProjectExtensionsResponse {
  projectId: string;
  plugins: PluginManifestSummary[];
  grants: StoredPluginProjectGrant[];
  manifests: { pluginId: string; digest: string }[];
}

export function projectExtensionRegistry(
  response: ProjectExtensionsResponse, projectId: string, prefs: PluginEnabledPrefs,
) {
  const valid = response?.projectId === projectId && Array.isArray(response.plugins) &&
    Array.isArray(response.grants) && Array.isArray(response.manifests);
  const plugins = valid ? response.plugins : [];
  const conflicts = findPluginContractConflicts(plugins);
  const blocked = new Set([
    ...conflicts.namespaceConflicts.flatMap(value => value.pluginIds),
    ...conflicts.contributionConflicts.flatMap(value => value.pluginIds),
  ]);
  const decisions = plugins.map(plugin => {
    const digest = response.manifests.find(entry => entry.pluginId === plugin.id)?.digest;
    const grants = response.grants.filter(grant =>
      grant.manifestDigest === digest && digest !== undefined);
    const access = evaluateProjectPluginAccess(plugin, {
      projectId, globalEnablement: {
        pluginId: plugin.id, enabled: isPluginEnabled(prefs, plugin.id), updatedAt: 0,
      }, grants,
    });
    return { plugin, access, available: response.projectId === projectId &&
      access.available && !blocked.has(plugin.id) };
  });
  const available = decisions.filter(entry => entry.available);
  return {
    decisions,
    projectPages: available.flatMap(({ plugin }) => plugin.projectPages),
    taskFields: available.flatMap(({ plugin }) => plugin.taskFields),
    artifactTypes: available.flatMap(({ plugin }) => plugin.artifactTypes),
    quickActions: available.flatMap(({ plugin }) => plugin.projectQuickActions),
  };
}
