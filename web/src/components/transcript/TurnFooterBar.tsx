import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, GitFork, Inbox } from 'lucide-react';
import { collectChatMessage } from '../../views/plan/chatIntake';
import '../../i18n/pmCatalogs';
import type { AcpUsage } from '../../lib/api';
import { desktopBridge } from '../../lib/desktop';
import {
  formatCacheHitRate,
  formatOutputSpeed,
  formatTurnClockTime,
  formatTurnDuration,
  resolveTurnOutputMetrics,
  resolveTurnTiming,
} from '../../lib/sessionUsage';
import type { TranscriptStore, TurnView } from '../../lib/transcriptStore';
import { useT } from '../../i18n/store';

export const SOVREL_FORK_SESSION_EVENT = 'sovrel:fork-session';

export interface ForkSessionEventDetail {
  sessionId: string | null;
  turnId: string;
}

export function isLiveTurnStatus(status: string): boolean {
  return /in[\s_-]?progress|running|wait|pending|active/i.test(status);
}

export function extractTurnAssistantMarkdown(
  turn: Pick<TurnView, 'itemIds'>,
  store: Pick<TranscriptStore, 'getItem'>,
): string {
  const parts: string[] = [];
  for (const itemId of turn.itemIds) {
    const item = store.getItem(itemId);
    if (!item) continue;
    if (item.type.toLowerCase().replace(/[_\s-]/g, '') !== 'agentmessage') continue;
    const text = item.text?.trim();
    if (text) parts.push(text);
  }
  return parts.join('\n\n');
}

export interface TurnFooterBarProps {
  sessionId?: string | null;
  turn: TurnView;
  store: Pick<TranscriptStore, 'getItem'>;
  fallbackUsage?: AcpUsage | null;
  onForkTurn?: (turnId: string) => void;
}

export const TurnFooterBar = memo(function TurnFooterBar({
  sessionId = null,
  turn,
  store,
  fallbackUsage = null,
  onForkTurn,
}: TurnFooterBarProps) {
  const { t } = useT();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null && typeof globalThis.clearTimeout === 'function') {
        globalThis.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const hasAssistantReply = turn.itemIds.some((itemId) => {
    const item = store.getItem(itemId);
    return item && item.type.toLowerCase().replace(/[_\s-]/g, '') === 'agentmessage';
  });

  const handleCopy = useCallback(async () => {
    const markdown = extractTurnAssistantMarkdown(turn, store);
    if (!markdown) return;
    try {
      await desktopBridge.copyText(markdown);
    } catch {
      try {
        await navigator.clipboard?.writeText(markdown);
      } catch {
        return;
      }
    }
    setCopied(true);
    if (copyTimerRef.current !== null && typeof globalThis.clearTimeout === 'function') {
      globalThis.clearTimeout(copyTimerRef.current);
    }
    if (typeof globalThis.setTimeout === 'function') {
      copyTimerRef.current = globalThis.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1800) as unknown as number;
    }
  }, [turn, store]);

  const handleFork = useCallback(() => {
    if (typeof globalThis.window !== 'undefined' && typeof CustomEvent === 'function') {
      globalThis.window.dispatchEvent(
        new CustomEvent<ForkSessionEventDetail>(SOVREL_FORK_SESSION_EVENT, {
          detail: { sessionId, turnId: turn.id },
        }),
      );
    }
    onForkTurn?.(turn.id);
  }, [onForkTurn, sessionId, turn.id]);

  if (!hasAssistantReply || isLiveTurnStatus(turn.status)) return null;

  const timing = resolveTurnTiming(turn, store, fallbackUsage);
  const metrics = resolveTurnOutputMetrics(
    {
      ...turn,
      startedAt: timing.startedAt,
      completedAt: timing.completedAt,
      durationMs: timing.durationMs ?? turn.durationMs,
    },
    fallbackUsage,
  );
  const timeText = formatTurnClockTime(timing.completedAt);
  const durationText = formatTurnDuration(timing.durationMs ?? metrics.durationMs);
  const cacheHitText = formatCacheHitRate(metrics.cacheHitRate);
  const speedText = formatOutputSpeed(metrics.tokensPerSecond);

  const hasMetrics =
    timeText !== null ||
    durationText !== null ||
    metrics.outputTokens !== null ||
    cacheHitText !== null ||
    speedText !== null;

  return (
    <div className="turn-footer-meta" data-turn-meta={turn.id}>
      <div className="turn-footer-meta__actions">
        <button type="button" className="turn-footer-meta__btn" data-turn-action="collect"
          title={t('pm.collect.title')} aria-label={t('pm.collect.title')}
          onClick={event => {
            const item = turn.itemIds.map(id => store.getItem(id)).find(entry =>
              entry?.type.toLowerCase().replace(/[_\s-]/g, '') === 'agentmessage');
            if (item?.text) collectChatMessage(event.currentTarget, item.text, item.id, sessionId ?? '');
          }}>
          <Inbox size={13} aria-hidden="true" /><span className="turn-footer-meta__btn-label">{t('pm.collect.title')}</span>
        </button>
        <button
          type="button"
          className={`turn-footer-meta__btn${copied ? ' is-copied' : ''}`}
          data-turn-action="copy"
          aria-label={
            copied
              ? t('console.transcript.copiedMessage')
              : t('console.transcript.copyMessage')
          }
          title={
            copied
              ? t('console.transcript.copiedMessage')
              : t('console.transcript.copyMessage')
          }
          onClick={() => void handleCopy()}
        >
          {copied ? (
            <Check size={13} aria-hidden="true" />
          ) : (
            <Copy size={13} aria-hidden="true" />
          )}
          <span className="turn-footer-meta__btn-label">
            {copied
              ? t('console.transcript.copiedMessage')
              : t('console.transcript.copyMessage')}
          </span>
        </button>
        <button
          type="button"
          className="turn-footer-meta__btn"
          data-turn-action="fork"
          aria-label={t('console.transcript.forkTurn')}
          title={t('console.transcript.forkTurn')}
          onClick={handleFork}
        >
          <GitFork size={13} aria-hidden="true" />
          <span className="turn-footer-meta__btn-label">
            {t('console.transcript.forkTurn')}
          </span>
        </button>
      </div>

      {hasMetrics ? (
        <div className="turn-footer-meta__metrics" data-turn-metrics={turn.id}>
          {timeText !== null ? (
            <span className="turn-footer-meta__item" data-turn-time={timeText}>
              {timeText}
            </span>
          ) : null}
          {durationText !== null ? (
            <span className="turn-footer-meta__item" data-turn-duration={durationText}>
              {durationText}
            </span>
          ) : null}
          {metrics.outputTokens !== null ? (
            <span
              className="turn-footer-meta__item"
              data-turn-output-tokens={metrics.outputTokens}
            >
              {t('console.transcript.turnOutputTokens', {
                tokens: metrics.outputTokens.toLocaleString(),
              })}
            </span>
          ) : null}
          {cacheHitText !== null ? (
            <span className="turn-footer-meta__item" data-turn-cache-rate={cacheHitText}>
              {t('console.transcript.turnCacheHitRate', { rate: cacheHitText })}
            </span>
          ) : null}
          {speedText !== null ? (
            <span className="turn-footer-meta__item" data-turn-tps={speedText}>
              {t('console.acp.speed', { tps: speedText })}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});
