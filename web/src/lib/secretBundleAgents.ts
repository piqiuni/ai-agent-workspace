import type { OwnerSecretBundleSummary, SecretBundleScopeType } from './api';

export type SecretBundleAgentId = 'codex' | 'agy' | 'claude-code' | 'custom';

export type SecretBundleAgentTitleKey =
  | 'wp11.secrets.agent.codex.title'
  | 'wp11.secrets.agent.agy.title'
  | 'wp11.secrets.agent.claude.title'
  | 'wp11.secrets.agent.custom.title';

export type SecretBundleAgentDescKey =
  | 'wp11.secrets.agent.codex.desc'
  | 'wp11.secrets.agent.agy.desc'
  | 'wp11.secrets.agent.claude.desc'
  | 'wp11.secrets.agent.custom.desc';

export type SecretBundleAgentValuePlaceholderKey =
  | 'wp11.secrets.agent.codex.valuePlaceholder'
  | 'wp11.secrets.agent.agy.valuePlaceholder'
  | 'wp11.secrets.agent.claude.valuePlaceholder'
  | 'wp11.secrets.agent.custom.valuePlaceholder';

export interface SecretBundleAgentPreset {
  id: SecretBundleAgentId;
  titleKey: SecretBundleAgentTitleKey;
  descKey: SecretBundleAgentDescKey;
  defaultScopeType: SecretBundleScopeType;
  defaultScopeId: string;
  defaultEntryName: string;
  defaultEntryKind: 'api_key' | 'oauth_token' | 'generic';
  entryNamePlaceholder: string;
  valuePlaceholderKey: SecretBundleAgentValuePlaceholderKey;
}

export const SECRET_BUNDLE_AGENT_PRESETS: readonly SecretBundleAgentPreset[] = [
  {
    id: 'codex',
    titleKey: 'wp11.secrets.agent.codex.title',
    descKey: 'wp11.secrets.agent.codex.desc',
    defaultScopeType: 'provider',
    defaultScopeId: 'codex',
    defaultEntryName: 'OPENAI_API_KEY',
    defaultEntryKind: 'api_key',
    entryNamePlaceholder: 'OPENAI_API_KEY / OPENAI_BASE_URL',
    valuePlaceholderKey: 'wp11.secrets.agent.codex.valuePlaceholder',
  },
  {
    id: 'agy',
    titleKey: 'wp11.secrets.agent.agy.title',
    descKey: 'wp11.secrets.agent.agy.desc',
    defaultScopeType: 'provider',
    defaultScopeId: 'agy',
    defaultEntryName: 'AGY_AUTH_CREDENTIALS',
    defaultEntryKind: 'oauth_token',
    entryNamePlaceholder: 'AGY_AUTH_CREDENTIALS',
    valuePlaceholderKey: 'wp11.secrets.agent.agy.valuePlaceholder',
  },
  {
    id: 'claude-code',
    titleKey: 'wp11.secrets.agent.claude.title',
    descKey: 'wp11.secrets.agent.claude.desc',
    defaultScopeType: 'provider',
    defaultScopeId: 'claude-code',
    defaultEntryName: 'ANTHROPIC_API_KEY',
    defaultEntryKind: 'api_key',
    entryNamePlaceholder: 'ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL',
    valuePlaceholderKey: 'wp11.secrets.agent.claude.valuePlaceholder',
  },
  {
    id: 'custom',
    titleKey: 'wp11.secrets.agent.custom.title',
    descKey: 'wp11.secrets.agent.custom.desc',
    defaultScopeType: 'profile',
    defaultScopeId: '',
    defaultEntryName: 'CUSTOM_ENV_TOKEN',
    defaultEntryKind: 'generic',
    entryNamePlaceholder: 'CUSTOM_ENV_VAR / TOKEN',
    valuePlaceholderKey: 'wp11.secrets.agent.custom.valuePlaceholder',
  },
] as const;

export function findSecretBundleAgentPreset(
  agentId: SecretBundleAgentId,
): SecretBundleAgentPreset {
  return (
    SECRET_BUNDLE_AGENT_PRESETS.find((preset) => preset.id === agentId) ??
    SECRET_BUNDLE_AGENT_PRESETS[0]!
  );
}

export function inferSecretBundleAgent(
  bundle: OwnerSecretBundleSummary,
): SecretBundleAgentId {
  if (bundle.scopeType === 'provider') {
    const id = bundle.scopeId.trim().toLowerCase();
    if (id === 'codex') return 'codex';
    if (id === 'agy') return 'agy';
    if (id === 'claude-code' || id === 'claude') return 'claude-code';
  }
  return 'custom';
}
