import * as React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, ChevronDown, ChevronUp, GitBranch, RotateCcw } from 'lucide-react';
import {
  api,
  type HostProviderCapability,
  type ProviderId,
  type TurnLinkRecord,
  type TurnLinkSegment,
} from '../lib/api';
import { useT } from '../i18n/store';
import type { MessageKey } from '../i18n/types';
import {
  composerInterruptAllowed,
  composerSendAllowed,
  composerSendBlockReason,
  nativeSlashBlockReason,
  nativeTerminalHandoff,
} from '../lib/providerCapability';
import { AgentProviderBadge } from './AgentProviderBadge';

export interface HandoffProviderOption {
  id: ProviderId;
  label: string;
  descKey: MessageKey;
}

export const HANDOFF_PROVIDERS: ReadonlyArray<HandoffProviderOption> = [
  { id: 'codex', label: 'Codex', descKey: 'composer.handoffAgent.desc.codex' },
  { id: 'agy', label: 'AGY', descKey: 'composer.handoffAgent.desc.agy' },
  { id: 'claude-code', label: 'Claude', descKey: 'composer.handoffAgent.desc.claude' },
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
  defaultOpen?: boolean;
  providers?: ReadonlyArray<HandoffProviderOption>;
  onSelectTarget: (provider: ProviderId) => void;
}

/**
 * Scalable single-pill Agent dropdown integrated into the Composer toolbar.
 * Shows the active/target Agent compactly and opens an upward popover menu so
 * adding future providers (Cursor, Gemini, OpenCode, etc.) never crowds the bar.
 */
export function HandoffProviderSelector({
  currentProvider,
  targetProvider,
  disabled = false,
  defaultOpen = false,
  providers = HANDOFF_PROVIDERS,
  onSelectTarget,
}: HandoffProviderSelectorProps) {
  const { t } = useT();
  const [open, setOpen] = useState(defaultOpen);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const isCrossAgent = targetProvider !== currentProvider;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && rootRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div
      ref={rootRef}
      className={`handoff-provider-dropdown${isCrossAgent ? ' is-handoff-armed' : ''}`}
      data-testid="handoff-provider-selector"
      data-current-provider={currentProvider}
      data-target-provider={targetProvider}
    >
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        className={`composer-chip composer-chip--provider handoff-provider-trigger${
          isCrossAgent ? ' is-handoff-armed' : ''
        }${open ? ' is-active' : ''}`}
        aria-label={t('composer.handoffAgent.groupAria')}
        title={t('composer.title.provider')}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls="composer-handoff-provider-menu"
        data-testid="handoff-provider-trigger"
        onClick={() => setOpen((current) => !current)}
      >
        <AgentProviderBadge provider={targetProvider} compact />
        {open ? (
          <ChevronUp size={12} aria-hidden="true" />
        ) : (
          <ChevronDown size={12} aria-hidden="true" />
        )}
      </button>

      {open ? (
        <div
          id="composer-handoff-provider-menu"
          className="handoff-provider-menu"
          role="menu"
          aria-label={t('composer.handoffAgent.menuTitle')}
          data-testid="handoff-provider-menu"
        >
          <div className="handoff-provider-menu__head">
            {t('composer.handoffAgent.menuTitle')}
          </div>
          <div className="handoff-provider-menu__list">
            {providers.map((entry) => {
              const active = targetProvider === entry.id;
              const isCurrent = currentProvider === entry.id;
              return (
                <button
                  key={entry.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  disabled={disabled}
                  data-handoff-option={entry.id}
                  data-handoff-active={active ? 'true' : 'false'}
                  className={`handoff-provider-menu__item${active ? ' is-active' : ''}`}
                  onClick={() => {
                    onSelectTarget(entry.id);
                    setOpen(false);
                    triggerRef.current?.focus();
                  }}
                >
                  <span className="handoff-provider-menu__main">
                    <span className="handoff-provider-menu__top">
                      <AgentProviderBadge provider={entry.id} compact />
                      {isCurrent ? (
                        <span className="handoff-provider-menu__origin">
                          {t('composer.handoffAgent.currentBadge')}
                        </span>
                      ) : null}
                    </span>
                    <span className="handoff-provider-menu__desc">{t(entry.descKey)}</span>
                  </span>
                  {active ? (
                    <Check size={13} className="handoff-provider-menu__check" aria-hidden="true" />
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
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
  segments: TurnLinkSegment[];
  applyLinks: (nextLinks: TurnLinkRecord[], nextGroupId?: string | null) => void;
}

export function useTurnLinkChain(
  hostId: string | null,
  sessionId: string | null,
): TurnLinkChainState {
  const [groupId, setGroupId] = useState<string | null>(null);
  const [links, setLinks] = useState<TurnLinkRecord[]>([]);
  const [segments, setSegments] = useState<TurnLinkSegment[]>([]);

  useEffect(() => {
    if (!hostId || !sessionId) {
      setGroupId(null);
      setLinks([]);
      setSegments([]);
      return;
    }
    let active = true;
    void api
      .turnLinks(hostId, sessionId, { includeTurns: true })
      .then((res) => {
        if (!active) return;
        setGroupId(res.groupId ?? null);
        setLinks(Array.isArray(res.links) ? res.links : []);
        setSegments(Array.isArray(res.segments) ? res.segments : []);
      })
      .catch(() => {
        if (!active) return;
        setGroupId(null);
        setLinks([]);
        setSegments([]);
      });
    return () => {
      active = false;
    };
  }, [hostId, sessionId]);

  const applyLinks = useCallback(
    (nextLinks: TurnLinkRecord[], nextGroupId?: string | null) => {
      setLinks(nextLinks);
      if (nextGroupId !== undefined) setGroupId(nextGroupId);
      if (hostId && sessionId && nextLinks.length > 1) {
        void api
          .turnLinks(hostId, sessionId, { includeTurns: true })
          .then((res) => {
            if (Array.isArray(res.segments)) setSegments(res.segments);
          })
          .catch(() => {
            /* Keep existing segments when refresh fails. */
          });
      }
    },
    [hostId, sessionId],
  );

  return { groupId, links, segments, applyLinks };
}

const MAX_PROVIDER_CAPABILITY_CACHE = 32;
const providerCapabilitiesCache = new Map<string, Record<string, HostProviderCapability>>();

function rememberProviderCapabilities(
  key: string,
  value: Record<string, HostProviderCapability>,
): void {
  providerCapabilitiesCache.delete(key);
  providerCapabilitiesCache.set(key, value);
  while (providerCapabilitiesCache.size > MAX_PROVIDER_CAPABILITY_CACHE) {
    const oldest = providerCapabilitiesCache.keys().next().value;
    if (oldest === undefined) break;
    providerCapabilitiesCache.delete(oldest);
  }
}

export function useHostProviderCapabilities(
  hostId: string | null,
  sessionId: string | null,
): Record<string, HostProviderCapability> {
  const sessionKey = hostId && sessionId ? `${hostId}:${sessionId}` : null;
  const hostKey = hostId ? `${hostId}:*` : null;
  const [byProvider, setByProvider] = useState<Record<string, HostProviderCapability>>(() => {
    if (sessionKey && providerCapabilitiesCache.has(sessionKey)) {
      return providerCapabilitiesCache.get(sessionKey)!;
    }
    if (hostKey && providerCapabilitiesCache.has(hostKey)) {
      return providerCapabilitiesCache.get(hostKey)!;
    }
    return {};
  });

  useEffect(() => {
    if (!hostId || !sessionId || !sessionKey || !hostKey) {
      setByProvider({});
      return;
    }
    const seed =
      providerCapabilitiesCache.get(sessionKey) ??
      providerCapabilitiesCache.get(hostKey);
    if (seed) {
      setByProvider(seed);
    }
    let active = true;
    void api
      .providerCapabilities(hostId, sessionId)
      .then((result) => {
        if (!active) return;
        const next: Record<string, HostProviderCapability> = {};
        for (const entry of result.providers) {
          next[`${hostId}:${entry.provider}`] = entry;
        }
        rememberProviderCapabilities(sessionKey, next);
        rememberProviderCapabilities(hostKey, next);
        setByProvider(next);
      })
      .catch(() => {
        if (active && !seed) setByProvider({});
      });
    return () => {
      active = false;
    };
  }, [hostId, sessionId, sessionKey, hostKey]);

  return byProvider;
}

export function resolveComposerInputState({
  hostId,
  hasSession,
  currentProvider,
  targetProvider,
  capabilitiesByProvider,
  text,
  error,
  t,
}: {
  hostId: string | null;
  hasSession: boolean;
  currentProvider: ProviderId;
  targetProvider: ProviderId;
  capabilitiesByProvider: Record<string, HostProviderCapability>;
  text: string;
  error: string;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
}) {
  const isCrossAgentHandoff = hasSession && targetProvider !== currentProvider;
  const currentCapability = hostId ? capabilitiesByProvider[`${hostId}:${currentProvider}`] ?? null : null;
  const targetCapability = hostId ? capabilitiesByProvider[`${hostId}:${targetProvider}`] ?? null : null;
  const capability = isCrossAgentHandoff ? targetCapability ?? currentCapability : currentCapability;
  const disabled =
    !hasSession ||
    (isCrossAgentHandoff
      ? targetCapability?.availability === 'missing' || targetCapability?.availability === 'unsupported'
      : !composerSendAllowed(currentCapability));
  const canInterrupt = hasSession && composerInterruptAllowed(currentCapability);
  const sendBlockReason = isCrossAgentHandoff ? null : composerSendBlockReason(currentCapability, t);
  const slashBlockReason = nativeSlashBlockReason(capability, t);
  const nativeHandoff = nativeTerminalHandoff(capability, text);
  const slashWarning =
    !nativeHandoff.visible && slashBlockReason && error !== slashBlockReason ? slashBlockReason : '';
  return {
    isCrossAgentHandoff,
    capability,
    disabled,
    canInterrupt,
    sendBlockReason,
    slashBlockReason,
    slashWarning,
  };
}
