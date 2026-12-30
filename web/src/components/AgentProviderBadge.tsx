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
  showLabel?: boolean;
}

function ProviderGlyph({ id, size }: { id: AgentBadgeProviderId; size: number }) {
  if (id === 'codex') {
    return (
      <svg className="agent-badge__glyph" width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M8 1.6L13.5 4.8V11.2L8 14.4L2.5 11.2V4.8L8 1.6Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        <path d="M6.2 6.2L4.6 8L6.2 9.8M9.8 6.2L11.4 8L9.8 9.8M8.6 5.6L7.4 10.4" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (id === 'agy') {
    return (
      <svg className="agent-badge__glyph" width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M8 1.5L10 6L14.5 8L10 10L8 14.5L6 10L1.5 8L6 6L8 1.5Z" fill="currentColor" fillOpacity="0.22" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
      </svg>
    );
  }
  if (id === 'claude-code') {
    return (
      <svg className="agent-badge__glyph" width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M8 2V14M2 8H14M3.76 3.76L12.24 12.24M12.24 3.76L3.76 12.24" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg className="agent-badge__glyph" width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="8" cy="8" r="2.2" fill="currentColor" />
    </svg>
  );
}

export function AgentProviderBadge({
  session,
  provider,
  className,
  compact = false,
  showLabel = false,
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

  const title =
    descriptor.origin === 'paseo'
      ? `${descriptor.label} · ${t('console.readonly.originPaseoBadge')}`
      : descriptor.label;

  const classes = [
    'agent-badge',
    `agent-badge--${descriptor.id}`,
    compact ? 'agent-badge--compact' : '',
    showLabel ? '' : 'agent-badge--icon-only',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span
      className={classes}
      data-agent-provider={descriptor.id}
      data-origin-source={descriptor.origin}
      title={title}
      aria-label={descriptor.label}
      role="img"
    >
      <ProviderGlyph id={descriptor.id} size={compact ? 12 : 14} />
      {showLabel ? <span>{descriptor.label}</span> : null}
    </span>
  );
}
