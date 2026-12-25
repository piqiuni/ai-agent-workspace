import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { desktopBridge } from '../../lib/desktop';
import { useT } from '../../i18n/store';

export interface MarkdownCopyButtonProps {
  text: string;
  kind: 'code' | 'quote';
  className?: string;
}

export function MarkdownCopyButton({ text, kind, className = '' }: MarkdownCopyButtonProps) {
  const { t } = useT();
  const [copied, setCopied] = useState(false);

  const label = copied
    ? t('workspace.copy.copied')
    : kind === 'code'
      ? t('workspace.copy.code')
      : t('workspace.copy.quote');

  const handleCopy = () => {
    void Promise.resolve(desktopBridge.copyText(text))
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      })
      .catch(() => setCopied(false));
  };

  return (
    <button
      type="button"
      className={`md-copy-btn md-copy-btn--${kind}${copied ? ' is-copied' : ''}${className ? ` ${className}` : ''}`}
      data-testid={kind === 'code' ? 'md-copy-code' : 'md-copy-quote'}
      aria-label={label}
      title={label}
      onClick={handleCopy}
    >
      {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
      <span>{label}</span>
    </button>
  );
}
