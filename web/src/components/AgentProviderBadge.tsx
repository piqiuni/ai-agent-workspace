import * as React from 'react';
import type { SessionSummary } from '../lib/api';

export type AgentBadgeProviderId = 'codex' | 'agy' | 'claude-code' | 'paseo';

export interface AgentProviderDescriptor {
  id: AgentBadgeProviderId;
  label: string;
}

export type AgentBadgeSessionInput = Pick<
  SessionSummary,
  'id' | 'provider' | 'source'
>;

export function resolveAgentProvider(
  session: AgentBadgeSessionInput,
): AgentProviderDescriptor {
  const isPaseo =
    session.source === 'paseo' ||
    session.id.startsWith('paseo:') ||
    String(session.provider ?? '').toLowerCase() === 'paseo';
  if (isPaseo) return { id: 'paseo', label: 'Paseo' };

  const providerId =
    session.provider ??
    (session.id.startsWith('agy:')
      ? 'agy'
      : session.id.startsWith('claude:')
        ? 'claude-code'
        : 'codex');

  if (providerId === 'agy') return { id: 'agy', label: 'AGY' };
  if (providerId === 'claude-code') return { id: 'claude-code', label: 'Claude' };
  return { id: 'codex', label: 'Codex' };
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
  const descriptor: AgentProviderDescriptor = session
    ? resolveAgentProvider(session)
    : provider === 'agy'
      ? { id: 'agy', label: 'AGY' }
      : provider === 'claude-code'
        ? { id: 'claude-code', label: 'Claude' }
        : provider === 'paseo'
          ? { id: 'paseo', label: 'Paseo' }
          : { id: 'codex', label: 'Codex' };

  const classes = [
    'agent-badge',
    `agent-badge--${descriptor.id}`,
    compact ? 'agent-badge--compact' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span className={classes} data-agent-provider={descriptor.id}>
      {descriptor.label}
    </span>
  );
}
