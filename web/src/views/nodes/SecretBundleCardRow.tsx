import { ChevronDown, ChevronUp, Eye, RotateCcw } from 'lucide-react';
import type {
  Host,
  OwnerSecretBundleDetail,
  OwnerSecretBundleSummary,
  ProfileV1,
} from '../../lib/api';
import { formatRelative } from '../../lib/format';
import {
  findSecretBundleAgentPreset,
  inferSecretBundleAgent,
} from '../../lib/secretBundleAgents';
import { describeSecretScope, shortDigest } from '../../lib/wp11ProfilesModel';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';

export interface SecretBundleCardRowProps {
  bundle: OwnerSecretBundleSummary;
  detail?: OwnerSecretBundleDetail;
  expanded: boolean;
  hosts: Host[];
  profiles: ProfileV1[];
  canUseLoopback: boolean;
  unsealBusy: boolean;
  onToggleDetail: (bundleId: string) => void;
  onRekey: (bundle: OwnerSecretBundleSummary) => void;
  onVerifyUnseal: (bundle: OwnerSecretBundleSummary) => void;
}

export function SecretBundleCardRow({
  bundle,
  detail,
  expanded,
  hosts,
  profiles,
  canUseLoopback,
  unsealBusy,
  onToggleDetail,
  onRekey,
  onVerifyUnseal,
}: SecretBundleCardRowProps) {
  const { t } = useT();
  const agentId = inferSecretBundleAgent(bundle);
  const preset = findSecretBundleAgentPreset(agentId);

  return (
    <article className="canvas-row" key={bundle.bundleId}>
      <div className="canvas-row__main">
        <div className="canvas-row__head">
          <span className="canvas-row__title">{t(preset.titleKey)}</span>
          <span className="canvas-chip canvas-chip--accent">
            {describeSecretScope(bundle.scopeType, bundle.scopeId, hosts, profiles)}
          </span>
          <span className="canvas-chip canvas-chip--ok">
            {t('wp11.secrets.recipientsCount', { count: bundle.recipientCount })}
          </span>
        </div>
        <p className="canvas-row__meta">
          {t('wp11.secrets.createdAt', { time: formatRelative(bundle.createdAt) })}
        </p>

        <details
          className="wp11-crypto-details"
          data-testid="wp11-bundle-crypto-details"
          open={expanded || undefined}
        >
          <summary>{t('wp11.secrets.cryptoDetailsSummary')}</summary>
          <div className="wp11-detail-box wp11-detail-box--crypto">
            <div className="wp11-kv">
              <span>{t('wp11.secrets.detailBundleId')}:</span>
              <code className="canvas-code">{bundle.bundleId}</code>
              <span className="canvas-chip">
                {t('wp11.secrets.revEpoch', {
                  rev: bundle.currentRevision,
                  epoch: bundle.currentKeyEpoch,
                })}
              </span>
              <span>{t('wp11.secrets.detailKeyEpoch')}:</span>
              <code className="canvas-code">{`keyEpoch ${bundle.currentKeyEpoch}`}</code>
              <span>{t('wp11.secrets.detailSender')}:</span>
              <code className="canvas-code">{bundle.senderDeviceId}</code>
              <span>{t('wp11.secrets.detailFingerprint')}:</span>
              <code className="canvas-code">
                {shortDigest(bundle.senderKeyFingerprint, 12, 8)}
              </code>
              <span>{t('wp11.secrets.detailCipherDigest')}:</span>
              <code className="canvas-code">
                {shortDigest(bundle.ciphertextSha256, 12, 8)}
              </code>
              <span>{t('wp11.secrets.detailAad')}:</span>
              <code className="canvas-code">{shortDigest(bundle.aadSha256, 12, 8)}</code>
              <span>{t('wp11.secrets.detailManifestHash')}:</span>
              <code className="canvas-code">
                {shortDigest(bundle.manifestTranscriptHash, 12, 8)}
              </code>
            </div>
            <div className="wp11-kv">
              <span>{t('wp11.secrets.detailRecipients')}:</span>
              {(detail?.recipients ??
                bundle.recipientDeviceIds.map((id) => ({
                  recipientDeviceId: id,
                  recipientKeyEpoch: 0,
                }))).map((recipient) => (
                <code className="canvas-code" key={recipient.recipientDeviceId}>
                  {recipient.recipientDeviceId}
                  {recipient.recipientKeyEpoch > 0
                    ? ` (e${recipient.recipientKeyEpoch})`
                    : ''}
                </code>
              ))}
            </div>
          </div>
        </details>
      </div>

      <div className="canvas-row__actions">
        <button
          type="button"
          className="button button--small button--ghost"
          onClick={() => onToggleDetail(bundle.bundleId)}
        >
          {expanded ? (
            <ChevronUp size={11} aria-hidden="true" />
          ) : (
            <ChevronDown size={11} aria-hidden="true" />
          )}
          <span>{expanded ? t('wp11.secrets.detailHide') : t('wp11.secrets.detailToggle')}</span>
        </button>
        <button
          type="button"
          className="button button--small button--ghost"
          disabled={!canUseLoopback}
          title={
            canUseLoopback
              ? t('wp11.secrets.actionRekey')
              : t('wp11.secrets.loopbackUnsupported')
          }
          onClick={() => onRekey(bundle)}
        >
          <RotateCcw size={11} aria-hidden="true" />
          <span>{t('wp11.secrets.actionRekey')}</span>
        </button>
        <button
          type="button"
          className="button button--small"
          disabled={!canUseLoopback || unsealBusy}
          title={
            canUseLoopback
              ? t('wp11.secrets.keysOnlyLabel')
              : t('wp11.secrets.loopbackUnsupported')
          }
          onClick={() => onVerifyUnseal(bundle)}
        >
          {unsealBusy ? <Spinner size={11} /> : <Eye size={11} aria-hidden="true" />}
          <span>
            {unsealBusy
              ? t('wp11.secrets.unsealBusy')
              : t('wp11.secrets.actionUnseal')}
          </span>
        </button>
      </div>
    </article>
  );
}
