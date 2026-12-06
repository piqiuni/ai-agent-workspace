import * as React from 'react';
import { useCallback, useEffect, useState } from 'react';
import { ArrowRight, GitBranch, RotateCcw } from 'lucide-react';
import {
  api,
  type ProviderId,
  type TurnLinkRecord,
} from '../lib/api';
import { useT } from '../i18n/store';
import { AgentProviderBadge } from './AgentProviderBadge';

export const HANDOFF_PROVIDERS: ReadonlyArray<{ id: ProviderId; label: string }> = [
  { id: 'codex', label: 'Codex' },
  { id: 'agy', label: 'AGY' },
  { id: 'claude-code', label: 'Claude' },
];

export function handoffProviderLabel(provider: ProviderId): string {
  if (provider === 'agy') return 'AGY';
  if (provider === 'claude-code') return 'Claude';
  return 'Codex';
}

export interface HandoffProviderSelectorProps {
  currentProvider: ProviderId;
  targetProvider: ProviderId;
  disabled?: boolean;
  onSelectTarget: (provider: ProviderId) => void;
}

/**
 * Compact per-turn Agent selector capsule integrated into the Composer toolbar.
 * Defaults to the active session's provider; clicking another provider arms a
 * structured cross-agent handoff for the next turn.
 */
export function HandoffProviderSelector({
  currentProvider,
  targetProvider,
  disabled = false,
  onSelectTarget,
}: HandoffProviderSelectorProps) {
  const { t } = useT();
  const isCrossAgent = targetProvider !== currentProvider;

  return (
    <div
      className={`composer-chip composer-chip--provider handoff-provider-capsule${
        isCrossAgent ? ' is-handoff-armed' : ''
      }`}
      role="group"
      aria-label={t('composer.handoffAgent.groupAria')}
      title={t('composer.title.provider')}
      data-testid="handoff-provider-selector"
      data-current-provider={currentProvider}
      data-target-provider={targetProvider}
    >
      {HANDOFF_PROVIDERS.map((entry) => {
        const active = targetProvider === entry.id;
        const isCurrent = currentProvider === entry.id;
        return (
          <button
            key={entry.id}
            type="button"
            disabled={disabled}
            aria-pressed={active}
            data-handoff-option={entry.id}
            data-handoff-active={active ? 'true' : 'false'}
            className={`handoff-provider-pill handoff-provider-pill--${entry.id}${
              active ? ' is-active' : ''
            }${isCurrent ? ' is-origin' : ''}`}
            onClick={() => onSelectTarget(entry.id)}
          >
            <AgentProviderBadge
              provider={entry.id}
              compact
              className={`handoff-provider-pill__badge${active ? ' is-active' : ''}`}
            />
          </button>
        );
      })}
    </div>
  );
}

export interface HandoffNoticeBannerProps {
  currentProvider: ProviderId;
  targetProvider: ProviderId;
  disabled?: boolean;
  onReset: () => void;
}

export function HandoffNoticeBanner({
  currentProvider,
  targetProvider,
  disabled = false,
  onReset,
}: HandoffNoticeBannerProps) {
  const { t } = useT();
  if (targetProvider === currentProvider) return null;

  const targetLabel = handoffProviderLabel(targetProvider);
  const currentLabel = handoffProviderLabel(currentProvider);

  return (
    <div
      className="handoff-notice-banner"
      role="status"
      data-testid="handoff-notice-banner"
      data-target-provider={targetProvider}
    >
      <GitBranch size={13} className="handoff-notice-banner__icon" aria-hidden="true" />
      <span className="handoff-notice-banner__text">
        {t('composer.handoffAgent.banner', { provider: targetLabel })}
      </span>
      <button
        type="button"
        className="handoff-notice-banner__reset"
        disabled={disabled}
        onClick={onReset}
      >
        <RotateCcw size={11} aria-hidden="true" />
        <span>{t('composer.handoffAgent.reset', { provider: currentLabel })}</span>
      </button>
    </div>
  );
}

export interface TurnLinkChainBarProps {
  links: readonly TurnLinkRecord[];
  currentSessionId: string | null;
  onSelectLink: (link: TurnLinkRecord) => void;
}

/**
 * Concise multi-agent handoff chain displayed at the top of a handed-off
 * conversation (e.g. `[Codex] → [AGY] → [Claude]`). Clicking any segment jumps
 * directly to its full native transcript.
 */
export function TurnLinkChainBar({
  links,
  currentSessionId,
  onSelectLink,
}: TurnLinkChainBarProps) {
  const { t } = useT();
  if (links.length <= 1) return null;

  return (
    <nav
      className="turn-link-chain"
      aria-label={t('composer.handoffAgent.chainAria')}
      data-testid="turn-link-chain"
    >
      <span className="turn-link-chain__label">
        <GitBranch size={12} aria-hidden="true" />
        <span>{t('composer.handoffAgent.chainLabel')}</span>
      </span>
      <ol className="turn-link-chain__list">
        {links.map((link, index) => {
          const isCurrent = link.sessionId === currentSessionId;
          const providerName = handoffProviderLabel(link.provider);
          const tooltipParts = [
            t('composer.handoffAgent.segmentTitle', {
              seq: link.seq,
              provider: providerName,
            }),
            link.title,
            link.handoffSummary,
          ].filter(Boolean);
          return (
            <li key={link.id} className="turn-link-chain__item">
              {index > 0 ? (
                <ArrowRight
                  size={11}
                  className="turn-link-chain__arrow"
                  aria-hidden="true"
                />
              ) : null}
              <button
                type="button"
                className={`turn-link-chain__node${isCurrent ? ' is-current' : ''}`}
                aria-current={isCurrent ? 'step' : undefined}
                title={tooltipParts.join(' — ')}
                data-turn-link-session={link.sessionId}
                data-turn-link-provider={link.provider}
                onClick={() => onSelectLink(link)}
              >
                <span className="turn-link-chain__seq">#{link.seq}</span>
                <AgentProviderBadge provider={link.provider} compact />
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

export interface TurnLinkChainState {
  groupId: string | null;
  links: TurnLinkRecord[];
  applyLinks: (nextLinks: TurnLinkRecord[], nextGroupId?: string | null) => void;
}

export function useTurnLinkChain(
  hostId: string | null,
  sessionId: string | null,
): TurnLinkChainState {
  const [groupId, setGroupId] = useState<string | null>(null);
  const [links, setLinks] = useState<TurnLinkRecord[]>([]);

  useEffect(() => {
    if (!hostId || !sessionId) {
      setGroupId(null);
      setLinks([]);
      return;
    }
    let active = true;
    void api
      .turnLinks(hostId, sessionId)
      .then((res) => {
        if (!active) return;
        setGroupId(res.groupId ?? null);
        setLinks(Array.isArray(res.links) ? res.links : []);
      })
      .catch(() => {
        if (!active) return;
        setGroupId(null);
        setLinks([]);
      });
    return () => {
      active = false;
    };
  }, [hostId, sessionId]);

  const applyLinks = useCallback(
    (nextLinks: TurnLinkRecord[], nextGroupId?: string | null) => {
      setLinks(nextLinks);
      if (nextGroupId !== undefined) setGroupId(nextGroupId);
    },
    [],
  );

  return { groupId, links, applyLinks };
}
