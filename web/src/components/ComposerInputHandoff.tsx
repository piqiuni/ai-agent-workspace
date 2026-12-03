import * as React from 'react';
import { SquareTerminal } from 'lucide-react';
import type { ProviderCapabilityDescriptor } from '../lib/api';
import {
  capabilityLabel,
  nativeInputLabel,
  nativeTerminalHandoff,
  providerInputEvidence,
} from '../lib/providerCapability';
import { useT } from '../i18n/store';

export function ComposerInputHandoff({
  descriptor,
  draft,
  providerLabel,
  onOpenTerminal,
}: {
  descriptor: ProviderCapabilityDescriptor | null | undefined;
  draft: string;
  providerLabel: string;
  onOpenTerminal?: (draft: string) => void;
}) {
  const { t } = useT();
  const handoff = nativeTerminalHandoff(descriptor, draft);
  if (!handoff.visible) return null;

  const evidence = providerInputEvidence(descriptor);
  const syntax = [
    handoff.syntax.slash ? t('composer.handoff.slash') : null,
    handoff.syntax.mention ? t('composer.handoff.mention') : null,
  ]
    .filter(Boolean)
    .join(' + ');
  const composerEvidence = [
    handoff.syntax.slash && evidence.composer.slash !== 'supported'
      ? evidence.composer.slash
      : null,
    handoff.syntax.mention && evidence.composer.mention !== 'supported'
      ? evidence.composer.mention
      : null,
  ];
  const unknownComposer = composerEvidence.includes('unknown');
  const reason = !onOpenTerminal
    ? t('composer.handoff.noTerminal')
    : handoff.blocker === 'native-transcript'
      ? t('composer.handoff.blockedTranscript')
      : handoff.blocker === 'unsupported'
        ? t('composer.handoff.blockedUnsupported')
        : handoff.blocker === 'unknown'
          ? t('composer.handoff.blockedUnknown')
          : null;

  return (
    <section className="composer-handoff" aria-label={t('composer.handoff.title')}>
      <div className="composer-handoff__head">
        <SquareTerminal size={13} aria-hidden="true" />
        <strong>{t('composer.handoff.title')}</strong>
      </div>
      <p className="composer-handoff__detail">
        {unknownComposer
          ? t('composer.handoff.detailUnknown', { syntax })
          : t('composer.handoff.detail', { syntax })}
      </p>
      <div className="composer-handoff__evidence">
        <div className="composer-handoff__surface">
          <span>{t('composer.handoff.composer')}</span>
          <span>
            <code>{t('composer.handoff.slashMark')}</code>
            {capabilityLabel(evidence.composer.slash, t)}
          </span>
          <span>
            <code>{t('composer.handoff.mentionMark')}</code>
            {capabilityLabel(evidence.composer.mention, t)}
          </span>
        </div>
        <div className="composer-handoff__surface">
          <span>{t('composer.handoff.terminal', { provider: providerLabel })}</span>
          <span>
            <code>{t('composer.handoff.slashMark')}</code>
            {nativeInputLabel(evidence.native.slash, t)}
          </span>
          <span>
            <code>{t('composer.handoff.mentionMark')}</code>
            {nativeInputLabel(evidence.native.mention, t)}
          </span>
        </div>
      </div>
      {reason ? (
        <p className="composer-handoff__reason">{reason}</p>
      ) : handoff.actionAvailable && onOpenTerminal ? (
        <button
          type="button"
          className="button button--small composer-handoff__action"
          onClick={() => onOpenTerminal(draft)}
        >
          <SquareTerminal size={12} aria-hidden="true" />
          {t('composer.handoff.action', { provider: providerLabel })}
        </button>
      ) : null}
      <p className="composer-handoff__keep">{t('composer.handoff.keepDraft')}</p>
    </section>
  );
}
