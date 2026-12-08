import * as React from 'react';
import { useState } from 'react';
import { ArrowRight, ChevronDown, ChevronUp, ExternalLink } from 'lucide-react';
import type { ProviderId, TurnLinkRecord } from '../lib/api';
import { useT } from '../i18n/store';
import { AgentProviderBadge } from './AgentProviderBadge';

export interface ProviderSwitchMarkerProps {
  fromProvider: ProviderId;
  toProvider: ProviderId;
  link: TurnLinkRecord;
  carriedTurns?: number;
  defaultExpanded?: boolean;
  onSelectSegment?: (link: TurnLinkRecord) => void;
}

function formatMarkerTime(createdAt: number): string {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return '';
  try {
    return new Date(createdAt).toLocaleTimeString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

export function ProviderSwitchMarker({
  fromProvider,
  toProvider,
  link,
  carriedTurns = 0,
  defaultExpanded = false,
  onSelectSegment,
}: ProviderSwitchMarkerProps) {
  const { t } = useT();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const summary = link.handoffSummary?.trim() || '';
  const hasDetails = Boolean(summary || link.cwd);
  const timeLabel = formatMarkerTime(link.createdAt);

  return (
    <div
      className="provider-switch-marker"
      data-from-provider={fromProvider}
      data-to-provider={toProvider}
      data-session-id={link.sessionId}
      data-seq={link.seq}
      role="separator"
      aria-label={t('composer.handoffAgent.switchDivider')}
    >
      <div className="provider-switch-marker__row">
        <span className="provider-switch-marker__line" aria-hidden="true" />
        <button
          type="button"
          className="provider-switch-marker__pill"
          disabled={!hasDetails}
          aria-expanded={hasDetails ? expanded : undefined}
          title={hasDetails ? t('composer.handoffAgent.toggleDetails') : undefined}
          onClick={() => {
            if (hasDetails) setExpanded((open) => !open);
          }}
        >
          <AgentProviderBadge provider={fromProvider} compact />
          <ArrowRight size={12} className="provider-switch-marker__arrow" aria-hidden="true" />
          <AgentProviderBadge provider={toProvider} compact />
          {carriedTurns > 0 ? (
            <span className="provider-switch-marker__meta">
              {t('composer.handoffAgent.carriedTurns', { count: carriedTurns })}
            </span>
          ) : null}
          {timeLabel ? <span className="provider-switch-marker__time">{timeLabel}</span> : null}
          {hasDetails ? (
            expanded ? (
              <ChevronUp size={12} className="provider-switch-marker__chevron" aria-hidden="true" />
            ) : (
              <ChevronDown size={12} className="provider-switch-marker__chevron" aria-hidden="true" />
            )
          ) : null}
        </button>
        {onSelectSegment ? (
          <button
            type="button"
            className="provider-switch-marker__jump"
            title={t('composer.handoffAgent.openSegment', { seq: link.seq })}
            onClick={() => onSelectSegment(link)}
          >
            <ExternalLink size={11} aria-hidden="true" />
            <span>#{link.seq}</span>
          </button>
        ) : null}
        <span className="provider-switch-marker__line" aria-hidden="true" />
      </div>
      {expanded && hasDetails ? (
        <div className="provider-switch-marker__details">
          {summary ? <div>{summary}</div> : null}
          {link.cwd ? <div className="provider-switch-marker__cwd">{link.cwd}</div> : null}
        </div>
      ) : null}
    </div>
  );
}
