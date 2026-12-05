import { Cable, Laptop, Radio, Terminal, type LucideIcon } from 'lucide-react';
import type { HostKind } from '../../lib/api';
import type { Translator } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';

export type ConnectionGuideMode = 'local' | 'ssh' | 'ws' | 'local-proxy';

interface ModeCardSpec {
  id: ConnectionGuideMode;
  icon: LucideIcon;
  tier?: 'recommended' | 'advanced';
  titleKey: MessageKey;
  badgeKey: MessageKey;
  summaryKey: MessageKey;
  useCaseKey: MessageKey;
  capabilityKey: MessageKey;
}

const MODE_CARDS: readonly ModeCardSpec[] = [
  {
    id: 'local',
    icon: Laptop,
    tier: 'recommended',
    titleKey: 'settings.hostGuide.localTitle',
    badgeKey: 'settings.hostGuide.localBadge',
    summaryKey: 'settings.hostGuide.localSummary',
    useCaseKey: 'settings.hostGuide.localUseCase',
    capabilityKey: 'settings.hostGuide.localCaps',
  },
  {
    id: 'ssh',
    icon: Terminal,
    titleKey: 'settings.hostGuide.sshTitle',
    badgeKey: 'settings.hostGuide.sshBadge',
    summaryKey: 'settings.hostGuide.sshSummary',
    useCaseKey: 'settings.hostGuide.sshUseCase',
    capabilityKey: 'settings.hostGuide.sshCaps',
  },
  {
    id: 'ws',
    icon: Radio,
    titleKey: 'settings.hostGuide.wsTitle',
    badgeKey: 'settings.hostGuide.wsBadge',
    summaryKey: 'settings.hostGuide.wsSummary',
    useCaseKey: 'settings.hostGuide.wsUseCase',
    capabilityKey: 'settings.hostGuide.wsCaps',
  },
  {
    id: 'local-proxy',
    icon: Cable,
    tier: 'advanced',
    titleKey: 'settings.hostGuide.proxyTitle',
    badgeKey: 'settings.hostGuide.proxyBadge',
    summaryKey: 'settings.hostGuide.proxySummary',
    useCaseKey: 'settings.hostGuide.proxyUseCase',
    capabilityKey: 'settings.hostGuide.proxyCaps',
  },
];

export function activeConnectionGuideMode(
  kind: HostKind,
  proxySocket: string,
  proxySelected: boolean,
): ConnectionGuideMode {
  if (kind === 'ssh') return 'ssh';
  if (kind === 'ws' || kind === 'agent') return 'ws';
  return proxySelected || proxySocket.trim().length > 0 ? 'local-proxy' : 'local';
}

export function ConnectionModeCards({
  kind,
  proxySocket,
  proxySelected,
  onSelectMode,
  t,
}: {
  kind: HostKind;
  proxySocket: string;
  proxySelected: boolean;
  onSelectMode: (mode: ConnectionGuideMode) => void;
  t: Translator['t'];
}) {
  const activeMode = activeConnectionGuideMode(kind, proxySocket, proxySelected);

  return (
    <div className="host-mode-guide" data-testid="host-connection-guide">
      <div className="host-mode-guide-head">
        <span className="host-mode-guide-title">{t('settings.hostGuide.heading')}</span>
        <span className="host-mode-guide-sub">{t('settings.hostGuide.subheading')}</span>
      </div>
      <div className="host-mode-grid">
        {MODE_CARDS.map((card) => {
          const Icon = card.icon;
          const active = activeMode === card.id;
          const badgeTone =
            card.tier === 'recommended'
              ? ' chip--ok host-mode-badge--recommended'
              : card.tier === 'advanced'
                ? ' chip--warn host-mode-badge--advanced'
                : active
                  ? ' chip--accent'
                  : '';
          return (
            <button
              type="button"
              key={card.id}
              data-connection-mode={card.id}
              data-mode-tier={card.tier ?? 'standard'}
              aria-pressed={active}
              className={`host-mode-card${active ? ' host-mode-card--active' : ''}${
                card.tier ? ` host-mode-card--${card.tier}` : ''
              }`}
              onClick={() => onSelectMode(card.id)}
            >
              <div className="host-mode-card-head">
                <Icon size={13} aria-hidden="true" />
                <span className="host-mode-card-title">{t(card.titleKey)}</span>
                <span className={`chip host-mode-badge${badgeTone}`}>
                  {t(card.badgeKey)}
                </span>
              </div>
              <p className="host-mode-card-summary">{t(card.summaryKey)}</p>
              <div className="host-mode-card-meta">
                <span>{t(card.useCaseKey)}</span>
                <span>{t(card.capabilityKey)}</span>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
