import { useSyncExternalStore } from 'react';
import {
  api,
  PLUGIN_SCHEMA_V2,
  type PluginEntrySlot,
  type PluginLinkItem,
  type PluginManifestSummary,
  type PluginPromptTemplate,
  type PluginsDiscoveryResponse,
  type PluginStatusWidget,
  type PluginTargetProvider,
  type PluginWorkflowPreset,
} from './api';
import {
  MEETINGS_PLUGIN_ID,
  isPluginEnabled,
  isSafePluginExternalUrl,
  loadPluginEnabledPrefs,
  setPluginEnabledPref,
  type PluginEnabledPrefs,
} from './pluginPrefs';

export const PLUGIN_MANIFEST_MAX_BYTES = 16_384;

export const MEETINGS_PLUGIN_MANIFEST: PluginManifestSummary = Object.freeze({
  schemaVersion: PLUGIN_SCHEMA_V2,
  id: MEETINGS_PLUGIN_ID,
  version: '1.0.0',
  displayName: 'Meetings',
  description:
    'Optional chunked audio import, speaker diarization, synced playback, and structured analysis (default OFF; excluded from Vault).',
  entrySlot: 'extensions',
  capabilities: ['readonly-panel', 'quick-action'],
  panelSummary:
    'Optional ADR 0036 meetings workbench. Audio is isolated under CODEX_HUB_DATA/meetings/, excluded from Vault backups, requires explicit recording consent, and supports one-click hard delete.',
  externalUrl: null,
  externalLabel: null,
  quickAction: 'open-meetings',
  quickActionLabel: 'Open Meetings',
  promptTemplates: [],
  workflowPresets: [],
  statusWidgets: [],
  links: [],
  dirName: MEETINGS_PLUGIN_ID,
}) as PluginManifestSummary;

export const OPTIONAL_BUILTIN_PLUGINS: readonly PluginManifestSummary[] =
  Object.freeze([MEETINGS_PLUGIN_MANIFEST]);

export interface ContributedPromptTemplate extends PluginPromptTemplate {
  pluginId: string;
  pluginName: string;
}

export interface ContributedWorkflowPreset extends PluginWorkflowPreset {
  pluginId: string;
  pluginName: string;
}

export interface ContributedStatusWidget extends PluginStatusWidget {
  pluginId: string;
  pluginName: string;
  entrySlot: PluginEntrySlot;
}

export interface ContributedLinkItem extends PluginLinkItem {
  pluginId: string;
  pluginName: string;
}

export interface AggregatedPluginContributions {
  promptTemplates: ContributedPromptTemplate[];
  workflowPresets: ContributedWorkflowPreset[];
  statusWidgets: ContributedStatusWidget[];
  links: ContributedLinkItem[];
}

export interface PluginContributionCounts {
  templates: number;
  presets: number;
  widgets: number;
  links: number;
  total: number;
}

export const EMPTY_PLUGIN_CONTRIBUTIONS: AggregatedPluginContributions =
  Object.freeze({
    promptTemplates: [],
    workflowPresets: [],
    statusWidgets: [],
    links: [],
  }) as AggregatedPluginContributions;

export function normalizePluginTargetProvider(
  provider?: string | null,
): PluginTargetProvider {
  if (provider === 'codex') return 'codex';
  if (provider === 'agy') return 'agy';
  if (provider === 'claude' || provider === 'claude-code') return 'claude';
  return 'any';
}

/**
 * Pure aggregation over discovered v1/v2 manifests and local per-user
 * enabled/disabled preferences (ADR 0027 §5). Disabled plugins are strictly
 * omitted, and every contribution requires its matching declared capability.
 */
export function aggregatePluginContributions(
  plugins: readonly PluginManifestSummary[],
  enabledPrefs: PluginEnabledPrefs,
): AggregatedPluginContributions {
  const promptTemplates: ContributedPromptTemplate[] = [];
  const workflowPresets: ContributedWorkflowPreset[] = [];
  const statusWidgets: ContributedStatusWidget[] = [];
  const links: ContributedLinkItem[] = [];

  for (const plugin of plugins) {
    if (!isPluginEnabled(enabledPrefs, plugin.id)) continue;

    if (
      plugin.capabilities.includes('prompt-templates') &&
      Array.isArray(plugin.promptTemplates)
    ) {
      for (const tpl of plugin.promptTemplates) {
        promptTemplates.push({
          ...tpl,
          targetProvider: tpl.targetProvider ?? 'any',
          pluginId: plugin.id,
          pluginName: plugin.displayName,
        });
      }
    }

    if (
      plugin.capabilities.includes('workflow-presets') &&
      Array.isArray(plugin.workflowPresets)
    ) {
      for (const preset of plugin.workflowPresets) {
        workflowPresets.push({
          ...preset,
          suggestedChecks: Array.isArray(preset.suggestedChecks)
            ? preset.suggestedChecks
            : [],
          pluginId: plugin.id,
          pluginName: plugin.displayName,
        });
      }
    }

    if (
      plugin.capabilities.includes('status-widgets') &&
      Array.isArray(plugin.statusWidgets)
    ) {
      for (const widget of plugin.statusWidgets) {
        statusWidgets.push({
          ...widget,
          pluginId: plugin.id,
          pluginName: plugin.displayName,
          entrySlot: plugin.entrySlot,
        });
      }
    }

    if (
      plugin.capabilities.includes('links-group') &&
      Array.isArray(plugin.links)
    ) {
      for (const link of plugin.links) {
        if (!isSafePluginExternalUrl(link.url)) continue;
        links.push({
          ...link,
          pluginId: plugin.id,
          pluginName: plugin.displayName,
        });
      }
    }
  }

  return { promptTemplates, workflowPresets, statusWidgets, links };
}

export function filterPromptTemplates(
  templates: readonly ContributedPromptTemplate[],
  options: {
    provider?: string | null;
    category?: string | null;
    query?: string;
  } = {},
): ContributedPromptTemplate[] {
  const normalizedProvider = options.provider
    ? normalizePluginTargetProvider(options.provider)
    : null;
  const category = options.category && options.category !== 'all' ? options.category : null;
  const q = (options.query ?? '').trim().toLowerCase();

  return templates.filter((item) => {
    if (
      normalizedProvider &&
      normalizedProvider !== 'any' &&
      item.targetProvider !== 'any' &&
      item.targetProvider !== normalizedProvider
    ) {
      return false;
    }
    if (category && (item.category ?? '') !== category) {
      return false;
    }
    if (!q) return true;
    const haystack = [
      item.title,
      item.description ?? '',
      item.category ?? '',
      item.pluginName,
      item.pluginId,
      item.prompt,
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

export function promptTemplateCategories(
  templates: readonly ContributedPromptTemplate[],
): string[] {
  const set = new Set<string>();
  for (const tpl of templates) {
    const trimmed = tpl.category?.trim();
    if (trimmed) set.add(trimmed);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

/**
 * Inserts a prompt template into the composer draft without ever sending it.
 */
export function insertPromptTemplateIntoDraft(
  currentDraft: string,
  prompt: string,
): string {
  const incoming = prompt.trim();
  if (!incoming) return currentDraft;
  if (!currentDraft.trim()) return incoming;
  return `${currentDraft.replace(/\s+$/, '')}\n\n${incoming}`;
}

/**
 * Formats a declarative workflow preset into an editable delegation task draft.
 * Human review and explicit confirmation remain mandatory (ADR 0017 / 0019 / 0027).
 */
export function formatWorkflowPresetPrompt(preset: PluginWorkflowPreset): string {
  const lines: string[] = [];
  if (preset.role.trim()) {
    lines.push(`[Role: ${preset.role.trim()}]`);
  }
  lines.push(preset.instructions.trim());
  const checks = (preset.suggestedChecks ?? [])
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (checks.length > 0) {
    lines.push('');
    lines.push('Suggested checks:');
    for (const check of checks) {
      lines.push(`- ${check}`);
    }
  }
  return lines.join('\n').trim();
}

export function filterStatusWidgetsBySlot(
  widgets: readonly ContributedStatusWidget[],
  slot?: PluginEntrySlot,
): ContributedStatusWidget[] {
  if (!slot) return [...widgets];
  return widgets.filter((widget) => widget.entrySlot === slot);
}

export function countPluginContributions(
  plugin: PluginManifestSummary,
): PluginContributionCounts {
  const templates = Array.isArray(plugin.promptTemplates)
    ? plugin.promptTemplates.length
    : 0;
  const presets = Array.isArray(plugin.workflowPresets)
    ? plugin.workflowPresets.length
    : 0;
  const widgets = Array.isArray(plugin.statusWidgets)
    ? plugin.statusWidgets.length
    : 0;
  const links = Array.isArray(plugin.links) ? plugin.links.length : 0;
  return {
    templates,
    presets,
    widgets,
    links,
    total: templates + presets + widgets + links,
  };
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function createManifestTemplateSkeleton(
  id = 'custom-team-helper',
): Record<string, unknown> {
  return {
    schemaVersion: PLUGIN_SCHEMA_V2,
    id,
    version: '1.0.0',
    displayName: 'Custom Team Helper',
    description: 'Declarative sovrel-plugin-v2 manifest with prompt templates and status widgets.',
    entrySlot: 'extensions',
    capabilities: ['readonly-panel', 'prompt-templates', 'links-group'],
    panelSummary: 'Declarative read-only helper installed locally under CODEX_HUB_DATA/plugins.',
    promptTemplates: [
      {
        id: 'focused-review',
        title: 'Focused diff review',
        description: 'Review staged changes for regressions and missing tests.',
        category: 'review',
        targetProvider: 'any',
        prompt:
          'Review the current diff for edge cases, security regressions, and missing unit test coverage. Summarize findings by severity.',
      },
    ],
    links: [
      {
        label: 'Project Runbook',
        url: 'https://example.com/runbook',
        description: 'HTTPS-only external runbook reference.',
      },
    ],
  };
}

export interface PluginEcosystemSnapshot {
  userId: string;
  discovery: PluginsDiscoveryResponse | null;
  enabledPrefs: PluginEnabledPrefs;
  contributions: AggregatedPluginContributions;
  loading: boolean;
  error: string;
}

export interface PluginEcosystemStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => PluginEcosystemSnapshot;
  syncUser: (userId: string) => void;
  syncPrefsFromStorage: () => void;
  setDiscovery: (discovery: PluginsDiscoveryResponse | null) => void;
  togglePlugin: (pluginId: string, enabled: boolean) => PluginEnabledPrefs;
  refresh: () => Promise<PluginsDiscoveryResponse | null>;
  reset: () => void;
}

export function createPluginEcosystemStore(): PluginEcosystemStore {
  const listeners = new Set<() => void>();
  let snapshot: PluginEcosystemSnapshot = {
    userId: 'anonymous',
    discovery: null,
    enabledPrefs: {},
    contributions: EMPTY_PLUGIN_CONTRIBUTIONS,
    loading: false,
    error: '',
  };

  const emit = (next: PluginEcosystemSnapshot) => {
    snapshot = next;
    for (const listener of [...listeners]) {
      listener();
    }
  };

  const recompute = (
    discovery: PluginsDiscoveryResponse | null,
    enabledPrefs: PluginEnabledPrefs,
  ): AggregatedPluginContributions =>
    discovery
      ? aggregatePluginContributions(discovery.plugins, enabledPrefs)
      : EMPTY_PLUGIN_CONTRIBUTIONS;

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return snapshot;
    },
    syncUser(userId) {
      const normalized = userId || 'anonymous';
      const enabledPrefs = loadPluginEnabledPrefs(normalized);
      emit({
        ...snapshot,
        userId: normalized,
        enabledPrefs,
        contributions: recompute(snapshot.discovery, enabledPrefs),
      });
    },
    syncPrefsFromStorage() {
      const enabledPrefs = loadPluginEnabledPrefs(snapshot.userId);
      emit({
        ...snapshot,
        enabledPrefs,
        contributions: recompute(snapshot.discovery, enabledPrefs),
      });
    },
    setDiscovery(discovery) {
      emit({
        ...snapshot,
        discovery,
        error: '',
        contributions: recompute(discovery, snapshot.enabledPrefs),
      });
    },
    togglePlugin(pluginId, enabled) {
      const updated = setPluginEnabledPref(snapshot.userId, pluginId, enabled);
      emit({
        ...snapshot,
        enabledPrefs: updated,
        contributions: recompute(snapshot.discovery, updated),
      });
      return updated;
    },
    async refresh() {
      emit({ ...snapshot, loading: true, error: '' });
      try {
        const result = await api.plugins();
        emit({
          ...snapshot,
          discovery: result,
          loading: false,
          error: '',
          contributions: recompute(result, snapshot.enabledPrefs),
        });
        return result;
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : '';
        emit({ ...snapshot, loading: false, error: detail });
        return null;
      }
    },
    reset() {
      emit({
        userId: 'anonymous',
        discovery: null,
        enabledPrefs: {},
        contributions: EMPTY_PLUGIN_CONTRIBUTIONS,
        loading: false,
        error: '',
      });
    },
  };
}

export const pluginEcosystemStore = createPluginEcosystemStore();

export function usePluginEcosystem(
  store: PluginEcosystemStore = pluginEcosystemStore,
): PluginEcosystemSnapshot {
  return useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
}
