import { useState } from 'react';
import { Check, Copy, Eye, Sparkles } from 'lucide-react';
import type { SessionSummary } from '../../lib/api';
import { desktopBridge } from '../../lib/desktop';
import {
  buildReadonlyContinuationContext,
  readonlyMirrorKind,
} from '../../lib/readonlySession';
import type { TranscriptStore, TurnView } from '../../lib/transcriptStore';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';

export function ReadonlySessionBanner({
  sessionId,
  session,
}: {
  sessionId: string | null;
  session: SessionSummary | null;
}) {
  const { t } = useT();
  const kind = readonlyMirrorKind(sessionId, session);
  if (!kind) return null;

  const badgeLabel =
    kind === 'paseo'
      ? t('console.readonly.paseoBadge')
      : t('console.readonly.agyLocalBadge');
  const meta =
    kind === 'paseo' && session?.paseoProvider
      ? session.paseoProvider
      : session?.model ?? null;

  return (
    <div
      className={`readonly-session-banner readonly-session-banner--${kind}`}
      role="status"
      data-readonly-kind={kind}
    >
      <span className="readonly-session-banner__badge">
        <Eye size={12} aria-hidden="true" />
        <span>{badgeLabel}</span>
      </span>
      {meta ? <span className="readonly-session-banner__meta">{meta}</span> : null}
      <span className="readonly-session-banner__hint">
        {kind === 'paseo'
          ? t('console.readonly.paseoBannerHint')
          : t('console.readonly.agyLocalBannerHint')}
      </span>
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
  const kind = readonlyMirrorKind(sessionId, session);
  if (!kind) return null;

  const badgeLabel =
    kind === 'paseo'
      ? t('console.readonly.paseoBadge')
      : t('console.readonly.agyLocalBadge');
  const detailLabel =
    kind === 'paseo'
      ? t('console.readonly.paseoDetail')
      : t('console.readonly.agyLocalDetail');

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
      className={`composer-readonly readonly-session-footer readonly-session-footer--${kind}`}
      data-readonly-footer={kind}
    >
      <div className="readonly-session-footer__copy">
        <span className="composer-readonly-headline">{badgeLabel}</span>
        <span className="composer-readonly-detail">{detailLabel}</span>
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
