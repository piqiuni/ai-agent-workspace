import { useState } from 'react';
import { MessageSquarePlus } from 'lucide-react';
import { useT } from '../../i18n/store';
import '../../i18n/aggregateMentionCatalogs';
import type { RecapPeriodKind } from '../../lib/api/recap';
import {
  dispatchNavigateToSessions,
  enqueueRecapCitationForChat,
  resolveAggregateMention,
  type AggregateMentionCitation,
  type AggregateMentionResolveInput,
  type AggregatePeriodKind,
} from '../../components/composer/AggregateMentionHelpers';

export interface DiscussRecapInChatInput {
  periodKind: RecapPeriodKind | 'yearly';
  periodKey: string;
  timeZone?: string;
  cutoverHour?: number;
  resolveFn?: (input: AggregateMentionResolveInput) => Promise<{ citation: AggregateMentionCitation }>;
  onNavigate?: () => void;
}

export async function discussRecapInChat({
  periodKind,
  periodKey,
  timeZone,
  cutoverHour,
  resolveFn = resolveAggregateMention,
  onNavigate = dispatchNavigateToSessions,
}: DiscussRecapInChatInput): Promise<AggregateMentionCitation> {
  const { citation } = await resolveFn({
    kind: 'recap',
    ref: `${periodKind}:${periodKey}`,
    ...(timeZone ? { timeZone } : {}),
    ...(cutoverHour !== undefined ? { cutoverHour } : {}),
  });
  enqueueRecapCitationForChat(citation, citation.source.hostName ?? null);
  onNavigate();
  return citation;
}

export interface RecapDiscussButtonProps {
  periodKind: AggregatePeriodKind;
  periodKey: string;
  timeZone?: string;
  cutoverHour?: number;
  disabled?: boolean;
  onDiscussInChat?: () => void;
  resolveFn?: DiscussRecapInChatInput['resolveFn'];
}

export function RecapDiscussButton({
  periodKind,
  periodKey,
  timeZone,
  cutoverHour,
  disabled = false,
  onDiscussInChat,
  resolveFn,
}: RecapDiscussButtonProps) {
  const { t } = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleClick = async () => {
    if (busy || disabled) return;
    setBusy(true);
    setError(null);
    try {
      await discussRecapInChat({
        periodKind,
        periodKey,
        timeZone,
        cutoverHour,
        resolveFn,
        onNavigate: onDiscussInChat ?? dispatchNavigateToSessions,
      });
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : t('recap.discuss.error'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="recap-meta-row">
      <button
        type="button"
        className="recap-btn"
        data-recap-discuss-btn="true"
        data-recap-discuss-period={`${periodKind}:${periodKey}`}
        aria-label={t('recap.discuss.ariaLabel', { period: periodKey })}
        disabled={disabled || busy}
        onClick={() => void handleClick()}
      >
        <MessageSquarePlus size={14} aria-hidden="true" />
        <span>{busy ? t('recap.discuss.loading') : t('recap.discuss.label')}</span>
      </button>
      {error ? (
        <span className="recap-scope-error" role="alert">
          {error}
        </span>
      ) : null}
    </span>
  );
}
