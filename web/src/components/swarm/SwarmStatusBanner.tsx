import { Network } from 'lucide-react';
import type { AgySwarmSnapshot, AgySwarmSummary, SessionStatus } from '../../lib/api';
import { deriveSwarmBannerState } from '../../lib/agySwarmModel';
import { useT } from '../../i18n/store';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/15-agy-swarm.css');
}

export interface SwarmStatusBannerProps {
  snapshot: AgySwarmSnapshot | null;
  summary?: AgySwarmSummary | null;
  sessionStatus?: SessionStatus;
  onOpenInspector: () => void;
}

/**
 * Compact status strip mounted above the composer during active AGY Swarms.
 * Eliminates the "silent hang" illusion while the coordinator sleeps on
 * `swarm_wait` and background workers continue executing.
 */
export function SwarmStatusBanner({
  snapshot,
  summary = null,
  sessionStatus,
  onOpenInspector,
}: SwarmStatusBannerProps) {
  const { t } = useT();
  const state = deriveSwarmBannerState({ snapshot, summary, sessionStatus });
  if (!state.visible) return null;

  return (
    <div className="swarm-banner-track">
      <div
        className={`swarm-banner${state.silentWait ? ' swarm-banner--silent-wait' : ''}`}
        role="status"
        aria-label={t('swarm.banner.label')}
        data-swarm-silent-wait={state.silentWait ? 'true' : 'false'}
      >
        <div className="swarm-banner__main">
          <div className="swarm-banner__line">
            <span
              className={`swarm-state-dot ${
                state.activeCount > 0 ? 'swarm-state-dot--working' : 'swarm-state-dot--waiting'
              }`}
              aria-hidden="true"
            />
            <span className="swarm-banner__counts">
              {t('swarm.banner.counts', {
                active: state.activeCount,
                waiting: state.waitingCount,
                seq: state.boardHeadSeq,
              })}
            </span>
            {state.planTotal > 0 ? (
              <span className="swarm-banner__plan">
                {t('swarm.overview.planProgress', {
                  done: state.planDone,
                  total: state.planTotal,
                })}
              </span>
            ) : null}
          </div>
          {state.silentWait ? (
            <div className="swarm-banner__hint">{t('swarm.banner.silentWait')}</div>
          ) : null}
          {state.workingMembers.length > 0 ? (
            <div className="swarm-banner__workers">
              {t('swarm.banner.workingList', {
                names: state.workingMembers.slice(0, 4).join(', '),
              })}
            </div>
          ) : null}
        </div>
        <button
          type="button"
          className="button button--small swarm-banner__action"
          onClick={onOpenInspector}
        >
          <Network size={12} aria-hidden="true" />
          <span>{t('swarm.banner.openInspector')}</span>
        </button>
      </div>
    </div>
  );
}
