import { Server } from 'lucide-react';
import type {
  UsageSpeedHostItem,
  UsageSpeedSessionItem,
  UsageTpsMode,
} from '../../lib/api';
import { useT } from '../../i18n/store';
import {
  formatSpeedTps,
  formatTtftMs,
  pickModeTps,
} from '../../lib/usageSpeedPrefs';
import { providerBadgeClass, providerDisplayName } from './usageFormat';
import { TrustedTpsRow } from './TrustedTpsMetrics';

export interface AgentSpeedSessionListProps {
  byHost: readonly UsageSpeedHostItem[];
  activeSessions: readonly UsageSpeedSessionItem[];
  tpsMode: UsageTpsMode;
}

function shortSessionId(sessionId: string): string {
  const clean = sessionId.replace(/^(?:claude:|agy:)/, '');
  return clean.length > 16 ? `${clean.slice(0, 8)}…${clean.slice(-4)}` : clean;
}

export function AgentSpeedSessionList({
  byHost,
  activeSessions,
  tpsMode,
}: AgentSpeedSessionListProps) {
  const { t } = useT();

  return (
    <div className="agent-speed-panel__lists">
      <div className="agent-speed-panel__list-box">
        <div className="agent-speed-section__title">{t('usage.speed.byHost')}</div>
        {byHost.length === 0 ? (
          <p className="agent-speed-empty">{t('usage.speed.noActiveHosts')}</p>
        ) : (
          <ul className="agent-speed-list">
            {byHost.map((host) => {
              const hostTps = pickModeTps(host, tpsMode);
              return (
                <li key={host.hostId} className="agent-speed-row">
                  <span className="agent-speed-row__name">
                    <Server size={12} aria-hidden="true" />
                    <span>{host.hostName}</span>
                    {host.providers.map((prov) => (
                      <span key={prov} className={providerBadgeClass(prov)}>
                        {providerDisplayName(prov)}
                      </span>
                    ))}
                  </span>
                  <span className="agent-speed-row__meta">
                    {`${t('usage.speed.hostConcurrency', { count: host.activeConcurrency })} · ${formatSpeedTps(hostTps)} tok/s`}
                  </span>
                  {host.trustedTps ? (
                    <TrustedTpsRow
                      metrics={host.trustedTps}
                      testId={`trusted-tps-host-${host.hostId}`}
                    />
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="agent-speed-panel__list-box">
        <div className="agent-speed-section__title">{t('usage.speed.activeSessions')}</div>
        {activeSessions.length === 0 ? (
          <p className="agent-speed-empty">{t('usage.speed.idleHint')}</p>
        ) : (
          <ul className="agent-speed-list">
            {activeSessions.slice(0, 16).map((sess) => {
              const sessTps = pickModeTps(sess, tpsMode);
              const ttft = formatTtftMs(sess.ttftMs);
              return (
                <li key={`${sess.hostId}:${sess.provider}:${sess.sessionId}`} className="agent-speed-row">
                  <span className="agent-speed-row__name">
                    <span className="canvas-chip" data-testid="agent-speed-session-host">
                      {sess.hostName}
                    </span>
                    <span className={providerBadgeClass(sess.provider)}>
                      {providerDisplayName(sess.provider)}
                    </span>
                    <span className="agent-speed-row__model" title={sess.model || sess.sessionId}>
                      {sess.model || shortSessionId(sess.sessionId)}
                    </span>
                    <span className="canvas-chip">
                      {sess.active ? t('usage.speed.sessionActive') : t('usage.speed.sessionRecent')}
                    </span>
                  </span>
                  <span className="agent-speed-row__meta">
                    {sess.active && sessTps <= 0
                      ? t('usage.speed.sessionThinking')
                      : `${formatSpeedTps(sessTps)} tok/s${ttft ? ` · ${t('usage.speed.ttftLabel', { ms: ttft })}` : ''}`}
                  </span>
                  {sess.trustedTps ? (
                    <TrustedTpsRow
                      metrics={sess.trustedTps}
                      testId={`trusted-tps-session-${sess.hostId}-${sess.provider}-${sess.sessionId}`}
                    />
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
