import '../../../i18n/projectExtensionsCatalogs';
import {
  ApiError,
  type PluginCapability,
  type PluginQuickAction,
  type PluginStatusWidgetSource,
} from '../../../lib/api';
import type { Translator } from '../../../i18n/store';
import type { MessageKey } from '../../../i18n/types';

type TranslateFn = Translator['t'];

export const CAPABILITY_LABEL_KEYS: Record<PluginCapability, MessageKey> = {
  'readonly-panel': 'shell.plugins.capReadonlyPanel',
  'external-link': 'shell.plugins.capExternalLink',
  'quick-action': 'shell.plugins.capQuickAction',
  'prompt-templates': 'shell.plugins.capPromptTemplates',
  'workflow-presets': 'shell.plugins.capWorkflowPresets',
  'status-widgets': 'shell.plugins.capStatusWidgets',
  'links-group': 'shell.plugins.capLinksGroup',
  'project-pages': 'pm.extensions.pages',
  'task-fields': 'pm.extensions.fields',
  'artifact-types': 'pm.extensions.artifacts',
  'project-quick-actions': 'pm.extensions.actions',
};

export const QUICK_ACTION_KEYS: Record<PluginQuickAction, MessageKey> = {
  'open-sessions': 'shell.plugins.quickAction.open-sessions',
  'open-orchestrate': 'shell.plugins.quickAction.open-orchestrate',
  'open-nodes': 'shell.plugins.quickAction.open-nodes',
  'open-collab': 'shell.plugins.quickAction.open-collab',
  'open-workers': 'shell.plugins.quickAction.open-workers',
  'open-inbox': 'shell.plugins.quickAction.open-inbox',
  'open-settings': 'shell.plugins.quickAction.open-settings',
  'open-meetings': 'shell.plugins.quickAction.open-meetings',
};

export const WIDGET_SOURCE_LABEL_KEYS: Record<
  PluginStatusWidgetSource,
  MessageKey
> = {
  'host-health': 'shell.plugins.widgetSource.host-health',
  'swarm-summary': 'shell.plugins.widgetSource.swarm-summary',
  'pending-approvals': 'shell.plugins.widgetSource.pending-approvals',
  'recent-delegations': 'shell.plugins.widgetSource.recent-delegations',
  'usage-summary': 'shell.plugins.widgetSource.usage-summary',
};

export const STARTER_PLUGIN_I18N_KEYS: Record<
  string,
  { nameKey: MessageKey; descKey: MessageKey; panelKey?: MessageKey }
> = {
  'incident-runbook': {
    nameKey: 'shell.plugins.starter.incidentRunbook.name',
    descKey: 'shell.plugins.starter.incidentRunbook.desc',
    panelKey: 'shell.plugins.starter.incidentRunbook.panel',
  },
  'pr-review-prompts': {
    nameKey: 'shell.plugins.starter.prReviewPrompts.name',
    descKey: 'shell.plugins.starter.prReviewPrompts.desc',
  },
  'release-checklist': {
    nameKey: 'shell.plugins.starter.releaseChecklist.name',
    descKey: 'shell.plugins.starter.releaseChecklist.desc',
  },
  'swarm-ops-hud': {
    nameKey: 'shell.plugins.starter.swarmOpsHud.name',
    descKey: 'shell.plugins.starter.swarmOpsHud.desc',
    panelKey: 'shell.plugins.starter.swarmOpsHud.panel',
  },
  'superpowers-tdd': {
    nameKey: 'shell.plugins.starter.superpowersTdd.name',
    descKey: 'shell.plugins.starter.superpowersTdd.desc',
    panelKey: 'shell.plugins.starter.superpowersTdd.panel',
  },
  'pair-coding-presets': {
    nameKey: 'shell.plugins.starter.pairCodingPresets.name',
    descKey: 'shell.plugins.starter.pairCodingPresets.desc',
  },
  'three-file-planning': {
    nameKey: 'shell.plugins.starter.threeFilePlanning.name',
    descKey: 'shell.plugins.starter.threeFilePlanning.desc',
    panelKey: 'shell.plugins.starter.threeFilePlanning.panel',
  },
  'security-audit-pack': {
    nameKey: 'shell.plugins.starter.securityAuditPack.name',
    descKey: 'shell.plugins.starter.securityAuditPack.desc',
  },
  meetings: {
    nameKey: 'shell.plugins.starter.meetings.name',
    descKey: 'shell.plugins.starter.meetings.desc',
    panelKey: 'shell.plugins.starter.meetings.panel',
  },
};

export const STARTER_WIDGET_I18N_KEYS: Record<
  string,
  { titleKey: MessageKey; subtitleKey: MessageKey }
> = {
  'release-pending-approvals': {
    titleKey: 'shell.plugins.starterWidget.releaseApprovals.title',
    subtitleKey: 'shell.plugins.starterWidget.releaseApprovals.subtitle',
  },
  'release-recent-delegations': {
    titleKey: 'shell.plugins.starterWidget.releaseDelegations.title',
    subtitleKey: 'shell.plugins.starterWidget.releaseDelegations.subtitle',
  },
  'collab-swarm-summary': {
    titleKey: 'shell.plugins.starterWidget.collabSwarm.title',
    subtitleKey: 'shell.plugins.starterWidget.collabSwarm.subtitle',
  },
  'collab-host-health': {
    titleKey: 'shell.plugins.starterWidget.collabHostHealth.title',
    subtitleKey: 'shell.plugins.starterWidget.collabHostHealth.subtitle',
  },
  'security-usage-summary': {
    titleKey: 'shell.plugins.starterWidget.securityUsage.title',
    subtitleKey: 'shell.plugins.starterWidget.securityUsage.subtitle',
  },
  'security-pending-approvals': {
    titleKey: 'shell.plugins.starterWidget.securityApprovals.title',
    subtitleKey: 'shell.plugins.starterWidget.securityApprovals.subtitle',
  },
};

const TARGET_PROVIDER_KEYS: Record<string, MessageKey> = {
  any: 'shell.plugins.provider.any',
  codex: 'shell.plugins.provider.codex',
  claude: 'shell.plugins.provider.claude',
  agy: 'shell.plugins.provider.agy',
};

const TEMPLATE_CATEGORY_KEYS: Record<string, MessageKey> = {
  review: 'shell.plugins.category.review',
  security: 'shell.plugins.category.security',
  testing: 'shell.plugins.category.testing',
  tdd: 'shell.plugins.category.tdd',
  debugging: 'shell.plugins.category.debugging',
  architecture: 'shell.plugins.category.architecture',
  persona: 'shell.plugins.category.persona',
  planning: 'shell.plugins.category.planning',
  release: 'shell.plugins.category.release',
  refactor: 'shell.plugins.category.refactor',
};

const PRESET_ROLE_KEYS: Record<string, MessageKey> = {
  'release-verifier': 'shell.plugins.role.releaseVerifier',
  'release-auditor': 'shell.plugins.role.releaseAuditor',
  'tdd-engineer': 'shell.plugins.role.tddEngineer',
  'pair-coder': 'shell.plugins.role.pairCoder',
  architect: 'shell.plugins.role.architect',
  'security-reviewer': 'shell.plugins.role.securityReviewer',
  'planning-lead': 'shell.plugins.role.planningLead',
  'security-auditor': 'shell.plugins.role.securityAuditor',
};

const COLLAB_STATUS_KEYS: Record<string, MessageKey> = {
  brief: 'shell.collab.status.brief',
  succeeded: 'shell.collab.status.succeeded',
  confirmed: 'shell.collab.status.confirmed',
  failed: 'shell.collab.status.failed',
  canceled: 'shell.collab.status.canceled',
  blocked: 'shell.collab.status.blocked',
  running: 'shell.collab.status.running',
  queued: 'shell.collab.status.queued',
  outcome_unknown: 'shell.collab.status.outcomeUnknown',
};

export function isStarterPluginId(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(STARTER_PLUGIN_I18N_KEYS, id);
}

export function localizePluginName(
  id: string,
  fallback: string,
  t: TranslateFn,
): string {
  const entry = STARTER_PLUGIN_I18N_KEYS[id];
  return entry ? t(entry.nameKey) : fallback;
}

export function localizePluginDescription(
  id: string,
  fallback: string,
  t: TranslateFn,
): string {
  const entry = STARTER_PLUGIN_I18N_KEYS[id];
  return entry ? t(entry.descKey) : fallback;
}

export function localizePluginPanelSummary(
  id: string,
  fallback: string | null | undefined,
  t: TranslateFn,
): string {
  const entry = STARTER_PLUGIN_I18N_KEYS[id];
  if (entry?.panelKey) return t(entry.panelKey);
  return fallback ?? '';
}

export function localizePluginQuickActionLabel(
  pluginId: string,
  action: PluginQuickAction,
  customLabel: string | null | undefined,
  t: TranslateFn,
): string {
  if (isStarterPluginId(pluginId) || !customLabel) {
    return t(QUICK_ACTION_KEYS[action]);
  }
  return customLabel;
}

export function localizeStarterWidget(
  widgetId: string,
  fallbackTitle: string,
  fallbackSubtitle: string | null | undefined,
  t: TranslateFn,
): { title: string; subtitle?: string } {
  const entry = STARTER_WIDGET_I18N_KEYS[widgetId];
  if (!entry) return { title: fallbackTitle, subtitle: fallbackSubtitle ?? undefined };
  return {
    title: t(entry.titleKey),
    subtitle: t(entry.subtitleKey),
  };
}

export function localizeTargetProvider(
  provider: string | null | undefined,
  t: TranslateFn,
): string {
  const normalized = (provider ?? 'any').toLowerCase();
  const key = TARGET_PROVIDER_KEYS[normalized];
  return key ? t(key) : provider ?? 'any';
}

export function localizeTemplateCategory(
  category: string,
  t: TranslateFn,
): string {
  const key = TEMPLATE_CATEGORY_KEYS[category.toLowerCase()];
  return key ? t(key) : category;
}

export function localizePresetRole(role: string, t: TranslateFn): string {
  const key = PRESET_ROLE_KEYS[role.toLowerCase()];
  return key ? t(key) : role;
}

export function localizeCollabStatus(status: string, t: TranslateFn): string {
  const key = COLLAB_STATUS_KEYS[status.toLowerCase()];
  return key ? t(key) : status;
}

export function pluginErrorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
