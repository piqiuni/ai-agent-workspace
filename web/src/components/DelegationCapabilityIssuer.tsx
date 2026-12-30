import { useEffect, useState } from 'react';
import '../i18n/dialogCatalogs';
import { Copy, KeyRound } from 'lucide-react';
import {
  desktopBridge,
  type DelegationCapabilityIssueInput,
} from '../lib/desktop';
import { FieldError } from './ui';
import { useT } from '../i18n/store';
import { startVisibilityInterval } from '../lib/visibilityInterval';

export function remainingCapabilitySeconds(expiresAt: number, now = Date.now()): number {
  return Math.max(0, Math.ceil((expiresAt - now) / 1_000));
}

export function DelegationCapabilityResult({
  filePath,
  expiresAt,
  now = Date.now(),
  copied = false,
  onCopy,
}: {
  filePath: string;
  expiresAt: number;
  now?: number;
  copied?: boolean;
  onCopy: () => void;
}) {
  const { t } = useT();
  const seconds = remainingCapabilitySeconds(expiresAt, now);
  return (
    <div className="delegation-capability-result" aria-live="polite">
      <div className="delegation-capability-meta">
        <span>{t('dialog.delegation.capability.file')}</span>
        <span>{t('dialog.delegation.capability.expiresIn', { seconds })}</span>
      </div>
      <code className="delegation-capability-path">{filePath}</code>
      <button
        type="button"
        className="button button--small"
        onClick={onCopy}
        title={t('common.action.copy')}
      >
        <Copy size={12} aria-hidden="true" />
        {copied ? t('common.action.copied') : t('common.action.copy')}
      </button>
    </div>
  );
}

/**
 * Mints a one-use CLI plan-entry capability for an already bound main session.
 * It creates no plan, dispatch intent, confirmation, or execution authority.
 */
export function DelegationCapabilityIssuer({
  binding,
}: {
  binding: DelegationCapabilityIssueInput | null;
}) {
  const { t } = useT();
  const [issued, setIssued] = useState<{ filePath: string; expiresAt: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!issued) return;
    return startVisibilityInterval(
      () => {
        const current = Date.now();
        setNow(current);
        if (current >= issued.expiresAt) {
          setIssued(null);
          setCopied(false);
        }
      },
      250,
      { pauseOnBlur: false, immediate: true },
    );
  }, [issued]);

  if (!desktopBridge.hasNativeShell || !binding) return null;

  const mint = async () => {
    setBusy(true);
    setError('');
    setCopied(false);
    try {
      const result = await desktopBridge.issueDelegationCapability(binding);
      if (!result) {
        setError(t('dialog.delegation.capability.unavailable'));
        return;
      }
      // Keep only the CLI file path and its expiry in React state. The nonce is
      // already encoded by the file name and is not rendered separately.
      setIssued({ filePath: result.filePath, expiresAt: result.expiresAt });
    } catch {
      setIssued(null);
      setError(t('dialog.delegation.capability.unavailable'));
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!issued) return;
    try {
      await desktopBridge.copyText(issued.filePath);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_500);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="delegation-capability-issuer">
      <div className="field-label">{t('dialog.delegation.capability.title')}</div>
      <div className="delegation-capability-actions">
        <button
          type="button"
          className="button button--small"
          disabled={busy}
          onClick={() => void mint()}
        >
          <KeyRound size={12} aria-hidden="true" />
          {t('dialog.delegation.capability.issue')}
        </button>
        <span className="field-hint">{t('dialog.delegation.capability.hint')}</span>
      </div>
      {issued ? (
        <DelegationCapabilityResult
          filePath={issued.filePath}
          expiresAt={issued.expiresAt}
          now={now}
          copied={copied}
          onCopy={() => void copy()}
        />
      ) : null}
      {error ? <FieldError>{error}</FieldError> : null}
    </div>
  );
}
