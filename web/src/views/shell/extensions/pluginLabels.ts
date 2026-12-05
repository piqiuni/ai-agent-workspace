import {
  ApiError,
  type PluginCapability,
  type PluginQuickAction,
  type PluginStatusWidgetSource,
} from '../../../lib/api';
import type { MessageKey } from '../../../i18n/types';

export const CAPABILITY_LABEL_KEYS: Record<PluginCapability, MessageKey> = {
  'readonly-panel': 'shell.plugins.capReadonlyPanel',
  'external-link': 'shell.plugins.capExternalLink',
  'quick-action': 'shell.plugins.capQuickAction',
  'prompt-templates': 'shell.plugins.capPromptTemplates',
  'workflow-presets': 'shell.plugins.capWorkflowPresets',
  'status-widgets': 'shell.plugins.capStatusWidgets',
  'links-group': 'shell.plugins.capLinksGroup',
};

export const QUICK_ACTION_KEYS: Record<PluginQuickAction, MessageKey> = {
  'open-sessions': 'shell.plugins.quickAction.open-sessions',
  'open-orchestrate': 'shell.plugins.quickAction.open-orchestrate',
  'open-nodes': 'shell.plugins.quickAction.open-nodes',
  'open-collab': 'shell.plugins.quickAction.open-collab',
  'open-workers': 'shell.plugins.quickAction.open-workers',
  'open-inbox': 'shell.plugins.quickAction.open-inbox',
  'open-settings': 'shell.plugins.quickAction.open-settings',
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

export function pluginErrorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
