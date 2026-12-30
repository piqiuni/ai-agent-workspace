import { useEffect, useState } from 'react';
import { Check, Pause, Play, Target } from 'lucide-react';
import { api, type SessionStatus } from '../lib/api';
import {
  buildGoalContinuePrompt,
  deriveGoalBannerState,
  dismissGoalForTurn,
  GOAL_STATE_CHANGE_EVENT,
  readGoalSessionOverride,
  setGoalPaused,
} from '../lib/goalMode';
import type { TranscriptStore, TurnView } from '../lib/transcriptStore';
import { useT } from '../i18n/store';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../styles/components/16-goal-banner.css');
}

export interface GoalStatusBannerProps {
  userId: string;
  hostId: string;
  sessionId: string;
  provider?: 'codex' | 'agy' | 'claude-code';
  agyConversationId?: string | null;
  cwd?: string | null;
  sessionTitle?: string | null;
  sessionStatus?: SessionStatus | null;
  running: boolean;
  activeTurnId: string | null;
  structure: readonly TurnView[];
  store: Pick<TranscriptStore, 'getItem'>;
}

export function GoalStatusBanner({
  userId,
  hostId,
  sessionId,
  provider,
  agyConversationId,
  cwd,
  sessionTitle,
  sessionStatus,
  running,
  activeTurnId,
  structure,
  store,
}: GoalStatusBannerProps) {
  const { t, locale } = useT();
  const [, setRevision] = useState(0);
  const [busyAction, setBusyAction] = useState<'pause' | 'continue' | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<{ hostId?: string; sessionId?: string }>).detail;
      if (!detail || (detail.hostId === hostId && detail.sessionId === sessionId)) {
        setRevision((value) => value + 1);
      }
    };
    window.addEventListener(GOAL_STATE_CHANGE_EVENT, onChange);
    return () => window.removeEventListener(GOAL_STATE_CHANGE_EVENT, onChange);
  }, [hostId, sessionId]);

  const override = readGoalSessionOverride(userId, hostId, sessionId);
  const state = deriveGoalBannerState({
    userId,
    hostId,
    sessionId,
    sessionTitle,
    sessionStatus,
    running,
    structure,
    store,
    override,
  });

  if (!state.visible) return null;

  const statusLabel =
    state.status === 'running'
      ? t('composer.goal.statusRunning')
      : state.status === 'paused'
        ? t('composer.goal.statusPaused')
        : t('composer.goal.statusIdle');

  const handlePause = async () => {
    if (busyAction) return;
    setBusyAction('pause');
    setError('');
    try {
      setGoalPaused(userId, hostId, sessionId, true);
      if (provider === 'agy' && agyConversationId) {
        await api.agyInterrupt(hostId, agyConversationId);
      } else {
        await api.interrupt(hostId, sessionId, activeTurnId ?? undefined);
      }
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : t('composer.goal.pauseFailed'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleContinue = async () => {
    if (busyAction) return;
    setBusyAction('continue');
    setError('');
    try {
      setGoalPaused(userId, hostId, sessionId, false);
      const text = buildGoalContinuePrompt(state.objective, locale);
      if (provider === 'agy' && agyConversationId) {
        await api.agySend(hostId, agyConversationId, text, { cwd: cwd ?? undefined });
      } else {
        await api.sendMessage(hostId, sessionId, { text });
      }
    } catch (cause) {
      setGoalPaused(userId, hostId, sessionId, true);
      setError(cause instanceof Error && cause.message ? cause.message : t('composer.goal.continueFailed'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleComplete = () => {
    if (!state.goalTurnId) return;
    dismissGoalForTurn(userId, hostId, sessionId, state.goalTurnId);
  };

  return (
    <div className="goal-banner-track">
      <div
        className={`goal-banner goal-banner--${state.status}`}
        role="status"
        data-testid="goal-status-banner"
        data-goal-status={state.status}
        aria-label={t('composer.goal.ariaLabel')}
      >
        <div className="goal-banner__main">
          <div className="goal-banner__meta">
            <span className="goal-banner__badge">
              <Target size={12} aria-hidden="true" />
              <span>{statusLabel}</span>
            </span>
            <span className="goal-banner__turns">
              {t('composer.goal.turns', { count: state.turnsSinceGoal })}
            </span>
          </div>
          <div
            className="goal-banner__objective"
            title={state.objective || t('composer.goal.defaultObjective')}
          >
            {state.objective || t('composer.goal.defaultObjective')}
          </div>
          {error ? <div className="goal-banner__error">{error}</div> : null}
        </div>
        <div className="goal-banner__actions">
          {state.canPause ? (
            <button
              type="button"
              className="button button--small goal-banner__btn"
              data-testid="goal-banner-pause"
              disabled={busyAction !== null}
              onClick={() => void handlePause()}
            >
              <Pause size={12} aria-hidden="true" />
              <span>{t('composer.goal.pause')}</span>
            </button>
          ) : (
            <button
              type="button"
              className="button button--small button--accent goal-banner__btn"
              data-testid="goal-banner-continue"
              disabled={busyAction !== null}
              onClick={() => void handleContinue()}
            >
              <Play size={12} aria-hidden="true" />
              <span>{t('composer.goal.continue')}</span>
            </button>
          )}
          <button
            type="button"
            className="button button--small button--ghost goal-banner__btn"
            data-testid="goal-banner-done"
            title={t('composer.goal.completeHint')}
            onClick={handleComplete}
          >
            <Check size={12} aria-hidden="true" />
            <span>{t('composer.goal.complete')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
