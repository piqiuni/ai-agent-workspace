import { useState } from 'react';
import {
  Check,
  Copy,
  Eye,
  GitBranch,
  Radio,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import type { SessionSummary } from '../../lib/api';
import { desktopBridge } from '../../lib/desktop';
import {
  buildReadonlyContinuationContext,
  isPaseoSession,
  sessionProviderModelIdentity,
  sessionInteractionMode,
} from '../../lib/readonlySession';
import type { TranscriptStore, TurnView } from '../../lib/transcriptStore';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';

if (typeof window !== 'undefined') {
  void import('../../styles/components/47-paseo-import-live.css');
}

export function ReadonlySessionBanner({
  sessionId,
  session,
}: {
  sessionId: string | null;
  session: SessionSummary | null;
}) {
  const { t } = useT();
  const mode = sessionInteractionMode(sessionId, session);
  if (!mode) return null;

  const isLiveExternal = mode === 'external-busy';
  const isDirectLocal = mode === 'agy-local-direct';
  const isPaseoMirror = mode === 'paseo-mirror';
  const fromPaseo = !isPaseoMirror && session?.originSource === 'paseo';

  const badgeLabel = isLiveExternal
    ? t('console.readonly.externalBusyBadge')
    : isDirectLocal
      ? t('console.readonly.agyLocalBadge')
      : t('console.readonly.paseoBadge');

  const hintLabel = isLiveExternal
    ? t('console.readonly.externalBusyBannerHint')
    : isDirectLocal
      ? t('console.readonly.agyLocalBannerHint')
      : t('console.readonly.paseoBannerHint');

  const meta = sessionProviderModelIdentity(session);

  const variantClass = isLiveExternal
    ? 'live'
    : isDirectLocal
      ? 'direct'
      : 'paseo';

  return (
    <div
      className={`readonly-session-banner readonly-session-banner--${variantClass}`}
      role="status"
      data-readonly-kind={mode}
    >
      <span className="readonly-session-banner__badge">
        {isLiveExternal ? (
          <Radio size={12} aria-hidden="true" className="readonly-session-banner__pulse" />
        ) : (
          <Eye size={12} aria-hidden="true" />
        )}
        <span>{badgeLabel}</span>
      </span>
      {fromPaseo ? (
        <span className="readonly-session-banner__origin">
          {t('console.readonly.originPaseoBadge')}
        </span>
      ) : null}
      {meta ? <span className="readonly-session-banner__meta">{meta}</span> : null}
      <span className="readonly-session-banner__hint">{hintLabel}</span>
    </div>
  );
}

export function ExternalBusyFooter({
  session,
  notice,
  rechecking = false,
  onRecheck,
  onBranchToNewConversation,
}: {
  session: SessionSummary | null;
  notice?: string;
  rechecking?: boolean;
  onRecheck?: () => void;
  onBranchToNewConversation?: () => void;
}) {
  const { t } = useT();
  const identity = sessionProviderModelIdentity(session);

  return (
    <div
      className="composer-readonly readonly-session-footer readonly-session-footer--live"
      role="status"
      data-readonly-footer="external-busy"
    >
      <div className="readonly-session-footer__copy">
        <span className="composer-readonly-headline">
          <Radio size={12} aria-hidden="true" className="readonly-session-banner__pulse" />
          <span>{t('console.readonly.externalBusyBadge')}</span>
        </span>
        <span className="composer-readonly-detail">
          {notice || t('console.readonly.externalBusyDetail')}
        </span>
        {identity ? (
          <span className="composer-readonly-detail readonly-session-footer__identity">
            {identity}
          </span>
        ) : null}
        <span className="composer-readonly-detail readonly-session-footer__context-disclosure">
          {t('console.readonly.branchContextHint')}
        </span>
      </div>
      <div className="readonly-session-footer__actions">
        {onRecheck ? (
          <button
            type="button"
            className="button button--small composer-readonly-action"
            data-testid="external-busy-recheck"
            disabled={rechecking}
            onClick={onRecheck}
          >
            {rechecking ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden="true" />}
            {rechecking ? t('console.readonly.rechecking') : t('console.readonly.recheckStatus')}
          </button>
        ) : null}
        <button
          type="button"
          className="button button--small composer-readonly-action"
          data-testid="external-busy-branch"
          disabled={!onBranchToNewConversation}
          onClick={onBranchToNewConversation}
        >
          <GitBranch size={12} aria-hidden="true" />
          {t('console.readonly.branchToNewConversation')}
        </button>
      </div>
    </div>
  );
}

export function ReadonlySessionFooter({
  sessionId,
  session,
  structure,
  store,
  continueBusy,
  continueError,
  onContinueInSovrel,
}: {
  sessionId: string | null;
  session: SessionSummary | null;
  structure: readonly TurnView[];
  store: TranscriptStore;
  continueBusy: boolean;
  continueError: string;
  onContinueInSovrel?: (contextSummary: string) => void;
}) {
  const { t } = useT();
  const [copied, setCopied] = useState(false);
  if (!isPaseoSession(sessionId, session)) return null;

  const badgeLabel = t('console.readonly.paseoBadge');
  const detailLabel = t('console.readonly.paseoDetail');
  const identity = sessionProviderModelIdentity(session);

  const handleCopy = async () => {
    try {
      const summary = buildReadonlyContinuationContext(session, structure, store);
      await desktopBridge.copyText(summary);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  const handleContinue = () => {
    if (!onContinueInSovrel || continueBusy) return;
    const summary = buildReadonlyContinuationContext(session, structure, store);
    onContinueInSovrel(summary);
  };

  return (
    <div
      className="composer-readonly readonly-session-footer readonly-session-footer--paseo"
      data-readonly-footer="paseo"
    >
      <div className="readonly-session-footer__copy">
        <span className="composer-readonly-headline">{badgeLabel}</span>
        <span className="composer-readonly-detail">{detailLabel}</span>
        {identity ? (
          <span className="composer-readonly-detail readonly-session-footer__identity">
            {identity}
          </span>
        ) : null}
        {continueError ? <span className="field-error">{continueError}</span> : null}
      </div>
      <div className="readonly-session-footer__actions">
        {onContinueInSovrel ? (
          <button
            type="button"
            className="button button--small button--accent composer-readonly-action"
            disabled={continueBusy}
            onClick={handleContinue}
          >
            {continueBusy ? <Spinner /> : <Sparkles size={12} aria-hidden="true" />}
            {continueBusy
              ? t('console.readonly.continuing')
              : t('console.readonly.continueInSovrel')}
          </button>
        ) : null}
        <button
          type="button"
          className="button button--small composer-readonly-action"
          onClick={() => void handleCopy()}
        >
          {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          {copied ? t('console.readonly.copiedContext') : t('console.readonly.copyContext')}
        </button>
      </div>
    </div>
  );
}
