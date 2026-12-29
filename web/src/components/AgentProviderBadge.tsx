import * as React from 'react';
import { useT } from '../i18n/store';
import type { SessionSummary } from '../lib/api';

export type AgentBadgeProviderId = 'codex' | 'agy' | 'claude-code' | 'paseo';

export interface AgentProviderDescriptor {
  id: AgentBadgeProviderId;
  label: string;
  origin?: 'paseo';
}

export type AgentBadgeSessionInput = Pick<
  SessionSummary,
  'id' | 'provider' | 'source'
> &
  Partial<Pick<SessionSummary, 'originSource' | 'paseoProvider'>>;

function normalizeUnderlyingProvider(
  raw: string | null | undefined,
): { id: 'codex' | 'agy' | 'claude-code'; label: string } | null {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value || value === 'paseo') return null;
  if (value === 'agy' || value === 'antigravity') return { id: 'agy', label: 'AGY' };
  if (value === 'claude-code' || value === 'claude' || value === 'anthropic') {
    return { id: 'claude-code', label: 'Claude' };
  }
  if (value === 'codex') return { id: 'codex', label: 'Codex' };
  return null;
}

export function resolveAgentProvider(
  session: AgentBadgeSessionInput,
): AgentProviderDescriptor {
  const isPaseo =
    session.source === 'paseo' ||
    session.id.startsWith('paseo:') ||
    String(session.provider ?? '').toLowerCase() === 'paseo';
  const hasPaseoOrigin = isPaseo || session.originSource === 'paseo';

  if (isPaseo) {
    const underlying =
      normalizeUnderlyingProvider(session.provider) ??
      normalizeUnderlyingProvider(session.paseoProvider);
    if (underlying) return { ...underlying, origin: 'paseo' };
    return { id: 'paseo', label: 'Paseo', origin: 'paseo' };
  }

  const normalized =
    normalizeUnderlyingProvider(session.provider) ??
    (session.id.startsWith('agy:')
      ? { id: 'agy' as const, label: 'AGY' }
      : session.id.startsWith('claude:')
        ? { id: 'claude-code' as const, label: 'Claude' }
        : { id: 'codex' as const, label: 'Codex' });

  return hasPaseoOrigin ? { ...normalized, origin: 'paseo' } : normalized;
}

export function tagToneIndex(tag: string): number {
  const normalized = tag.trim().toLowerCase();
  if (normalized === 'bug' || normalized === '重要' || normalized === 'important' || normalized === 'urgent') {
    return 0;
  }
  if (normalized === '待跟进' || normalized === 'follow-up' || normalized === 'todo') {
    return 1;
  }
  if (normalized === '进行中' || normalized === 'in progress' || normalized === 'wip') {
    return 2;
  }
  if (normalized === '已完成' || normalized === 'done' || normalized === 'verified') {
    return 3;
  }
  if (normalized === '参考' || normalized === 'reference' || normalized === 'design') {
    return 4;
  }
  let hash = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    hash = (hash * 31 + normalized.charCodeAt(i)) >>> 0;
  }
  return hash % 6;
}

export interface AgentProviderBadgeProps {
  session?: AgentBadgeSessionInput;
  provider?: AgentBadgeProviderId;
  className?: string;
  compact?: boolean;
}

export function AgentProviderBadge({
  session,
  provider,
  className,
  compact = false,
}: AgentProviderBadgeProps) {
  const { t } = useT();
  const descriptor: AgentProviderDescriptor = session
    ? resolveAgentProvider(session)
    : provider === 'agy'
      ? { id: 'agy', label: 'AGY' }
      : provider === 'claude-code'
        ? { id: 'claude-code', label: 'Claude' }
        : provider === 'paseo'
          ? { id: 'paseo', label: 'Paseo' }
          : { id: 'codex', label: 'Codex' };

  const originTitle =
    descriptor.origin === 'paseo'
      ? t('console.readonly.originPaseoBadge')
      : undefined;

  const classes = [
    'agent-badge',
    `agent-badge--${descriptor.id}`,
    compact ? 'agent-badge--compact' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span
      className={classes}
      data-agent-provider={descriptor.id}
      data-origin-source={descriptor.origin}
      title={originTitle}
    >
      {descriptor.label}
    </span>
  );
}
