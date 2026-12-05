import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChevronDown, ChevronUp, Eye, KeyRound, Lock, RefreshCw, RotateCcw,
  ShieldAlert, ShieldCheck, Upload,
} from 'lucide-react';
import {
  api, ApiError,
  type DeviceAuditEntry, type DeviceRecord, type Host,
  type OwnerSecretBundleDetail, type OwnerSecretBundleSummary,
  type ProfileV1, type SecretBundleScopeType, type User,
} from '../../lib/api';
import { desktopBridge, type SecretBundleFetchUnsealResult } from '../../lib/desktop';
import { auditScopeLabel, boundedDeviceAudit } from '../../lib/devicePairing';
import { formatRelative } from '../../lib/format';
import {
  activeAuthorizedDevices, buildSealUploadPayloadInputs, describeSecretScope,
  filterSecretBundleAudit, isSecretBundleAuditAction, shortDigest,
} from '../../lib/wp11ProfilesModel';
import { PROVIDER_IDS } from '../../../../server/src/contracts.js';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/wp11SyncCatalogs';
import { SecretBundleSealForm } from './SecretBundleSealForm';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/34-wp11-sync.css');
}

export interface NodesSecretBundlesSectionProps {
  user: User;
  hosts: Host[];
  profiles: ProfileV1[];
  /** Optional overrides for deterministic SSR/unit tests. */
  initialBundles?: OwnerSecretBundleSummary[];
  initialDevices?: DeviceRecord[];
  initialAudit?: DeviceAuditEntry[];
  loopbackSupported?: boolean;
}

function errorMessageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

function auditResultTone(result: string): string {
  if (['created', 'rekeyed', 'fetched', 'approved'].includes(result)) {
    return 'canvas-chip canvas-chip--ok';
  }
  if (['rejected', 'revoked', 'denied'].includes(result)) {
    return 'canvas-chip canvas-chip--danger';
  }
  return 'canvas-chip';
}

const AUDIT_ACTION_KEY = {
  secret_bundle_create: 'wp11.secrets.actionLabelCreate',
  secret_bundle_rekey: 'wp11.secrets.actionLabelRekey',
  secret_bundle_fetch: 'wp11.secrets.actionLabelFetch',
  secret_bundle_rejected: 'wp11.secrets.actionLabelRejected',
  approve: 'wp11.secrets.actionLabelApprove',
  deny: 'wp11.secrets.actionLabelDeny',
  revoke: 'wp11.secrets.actionLabelRevoke',
} as const;

export function NodesSecretBundlesSection({
  user,
  hosts,
  profiles,
  initialBundles,
  initialDevices,
  initialAudit,
  loopbackSupported,
}: NodesSecretBundlesSectionProps) {
  const { t } = useT();
  const isAdmin = user.role === 'admin';
  const canUseLoopback = loopbackSupported ?? desktopBridge.secretBundle.isSupported();

  const [bundles, setBundles] = useState<OwnerSecretBundleSummary[]>(initialBundles ?? []);
  const [detailsById, setDetailsById] = useState<Record<string, OwnerSecretBundleDetail>>({});
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [devices, setDevices] = useState<DeviceRecord[]>(initialDevices ?? []);
  const [audit, setAudit] = useState<DeviceAuditEntry[]>(initialAudit ?? []);
  const [auditOnlySecrets, setAuditOnlySecrets] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [statusNotice, setStatusNotice] = useState('');
  const [unsealSummary, setUnsealSummary] = useState<SecretBundleFetchUnsealResult | null>(null);
  const [unsealBusyId, setUnsealBusyId] = useState<string | null>(null);

  const [sealFormMode, setSealFormMode] = useState<'closed' | 'create' | 'rekey'>('closed');
  const [rekeyTarget, setRekeyTarget] = useState<OwnerSecretBundleSummary | null>(null);
  const [scopeType, setScopeType] = useState<SecretBundleScopeType>('profile');
  const [scopeId, setScopeId] = useState('');
  const [entryName, setEntryName] = useState('');
  const [entryKind, setEntryKind] = useState('api_key');
  const [entryValue, setEntryValue] = useState('');
  const [recipientDeviceId, setRecipientDeviceId] = useState('');
  const [recipientX25519Key, setRecipientX25519Key] = useState('');
  const [sealBusy, setSealBusy] = useState(false);

  const clearSensitiveInputs = useCallback(() => {
    setEntryValue('');
    setRecipientX25519Key('');
  }, []);

  useEffect(() => clearSensitiveInputs, [clearSensitiveInputs]);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const bundlesRes = await api.secretBundles();
      setBundles(bundlesRes.bundles);
      if (isAdmin) {
        const registry = await api.devices();
        setDevices(registry.devices);
        setAudit(boundedDeviceAudit(registry.audit, 24));
      }
    } catch (cause) {
      setError(errorMessageOf(cause, t('wp11.secrets.loadError')));
    } finally {
      setLoading(false);
    }
  }, [isAdmin, t]);

  useEffect(() => {
    if (initialBundles !== undefined) return;
    void loadData();
  }, [initialBundles, loadData]);

  const activeDevices = useMemo(() => activeAuthorizedDevices(devices), [devices]);
  const secretAuditCount = useMemo(
    () => audit.filter((entry) => isSecretBundleAuditAction(entry.action)).length,
    [audit],
  );
  const visibleAudit = useMemo(
    () => filterSecretBundleAudit(audit, auditOnlySecrets),
    [audit, auditOnlySecrets],
  );

  const auditActionLabel = (action: string): string => {
    const key = AUDIT_ACTION_KEY[action as keyof typeof AUDIT_ACTION_KEY];
    return key ? t(key) : action;
  };

  const openCreateSealForm = () => {
    if (!canUseLoopback) return;
    clearSensitiveInputs();
    setError('');
    setStatusNotice('');
    setRekeyTarget(null);
    setScopeType(profiles.length > 0 ? 'profile' : 'provider');
    setScopeId(profiles[0]?.id ?? PROVIDER_IDS[0]);
    setRecipientDeviceId(activeDevices[0]?.id ?? '');
    setSealFormMode('create');
  };

  const openRekeySealForm = (bundle: OwnerSecretBundleSummary) => {
    if (!canUseLoopback) return;
    clearSensitiveInputs();
    setError('');
    setStatusNotice('');
    setRekeyTarget(bundle);
    setScopeType(bundle.scopeType);
    setScopeId(bundle.scopeId);
    setRecipientDeviceId(activeDevices[0]?.id ?? '');
    setSealFormMode('rekey');
  };

  const closeSealForm = () => {
    clearSensitiveInputs();
    setEntryName('');
    setRekeyTarget(null);
    setSealFormMode('closed');
  };

  const handleToggleDetail = async (bundleId: string) => {
    if (expandedId === bundleId) {
      setExpandedId(null);
      return;
    }
    setExpandedId(bundleId);
    if (detailsById[bundleId]) return;
    try {
      const res = await api.secretBundle(bundleId);
      setDetailsById((current) => ({ ...current, [bundleId]: res.bundle }));
    } catch (cause) {
      setError(errorMessageOf(cause, t('wp11.secrets.loadError')));
    }
  };

  const handleSealSubmit = async () => {
    if (!canUseLoopback || sealBusy) return;
    setError('');
    setStatusNotice('');
    const selectedDevice = activeDevices.find((item) => item.id === recipientDeviceId);
    const built = buildSealUploadPayloadInputs({
      entryName,
      entryKind,
      entryValue,
      recipientDevice: selectedDevice,
      recipientX25519PublicKey: recipientX25519Key,
    });
    if (!built.ok || !scopeId.trim()) {
      setError(t('wp11.secrets.sealValidation'));
      return;
    }

    setSealBusy(true);
    try {
      const outcome = await desktopBridge.secretBundle.sealUpload({
        mode: sealFormMode === 'rekey' ? 'rekey' : 'create',
        ...(rekeyTarget
          ? {
              bundleId: rekeyTarget.bundleId,
              expectedRevision: rekeyTarget.currentRevision,
              currentKeyEpoch: rekeyTarget.currentKeyEpoch,
            }
          : {}),
        scopeType,
        scopeId: scopeId.trim(),
        entries: built.entries,
        recipients: built.recipients,
      });
      if (outcome.status === 'ok') {
        setStatusNotice(
          t('wp11.secrets.sealSuccess', {
            bundleId: outcome.data.bundleId,
            rev: outcome.data.revision,
            epoch: outcome.data.keyEpoch,
            count: outcome.data.recipientCount,
          }),
        );
        closeSealForm();
        await loadData();
      } else if (outcome.status === 'unsupported') {
        setError(t('wp11.secrets.loopbackUnsupported'));
      } else {
        setError(t('wp11.secrets.ipcError', { code: outcome.code }));
      }
    } finally {
      clearSensitiveInputs();
      setSealBusy(false);
    }
  };

  const handleVerifyUnseal = async (bundle: OwnerSecretBundleSummary) => {
    if (!canUseLoopback || unsealBusyId) return;
    setUnsealBusyId(bundle.bundleId);
    setError('');
    setStatusNotice('');
    try {
      const outcome = await desktopBridge.secretBundle.fetchUnseal({
        bundleId: bundle.bundleId,
        revision: bundle.currentRevision,
        scopeType: bundle.scopeType,
        scopeId: bundle.scopeId,
        senderKeyFingerprint: bundle.senderKeyFingerprint,
        keysOnly: true,
      });
      if (outcome.status === 'ok') {
        setUnsealSummary({ ...outcome.data, keysOnly: true, entries: undefined });
        await loadData();
      } else if (outcome.status === 'unsupported') {
        setError(t('wp11.secrets.loopbackUnsupported'));
      } else {
        setError(t('wp11.secrets.ipcError', { code: outcome.code }));
      }
    } finally {
      setUnsealBusyId(null);
    }
  };

  return (
    <section className="canvas-card" aria-label={t('wp11.secrets.title')}>
      <header className="canvas-card__head">
        <div className="canvas-card__title-group">
          <Lock size={14} aria-hidden="true" />
          <h2 className="canvas-card__title">{t('wp11.secrets.title')}</h2>
          <span className="canvas-chip">
            {t('wp11.secrets.count', { count: bundles.length })}
          </span>
        </div>
        <div className="canvas-card__actions">
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={loading}
            onClick={() => void loadData()}
          >
            {loading ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden="true" />}
            <span>{t('wp11.secrets.refresh')}</span>
          </button>
          <button
            type="button"
            className="button button--small button--accent"
            disabled={!canUseLoopback}
            title={
              canUseLoopback
                ? t('wp11.secrets.loopbackReady')
                : t('wp11.secrets.loopbackUnsupported')
            }
            onClick={openCreateSealForm}
          >
            <Upload size={12} aria-hidden="true" />
            <span>{t('wp11.secrets.actionCreate')}</span>
          </button>
        </div>
      </header>

      <p className="canvas-note" data-testid="wp11-secrets-intro">
        {t('wp11.secrets.simpleIntro')}
      </p>

      <details className="wp11-banner wp11-banner--warn" data-testid="wp11-secret-policy">
        <summary style={{ cursor: 'pointer', fontWeight: 500 }}>
          {t('wp11.secrets.techDetailsSummary')}
        </summary>
        <div className="wp11-banner__row">
          <ShieldAlert size={14} aria-hidden="true" />
          <span>{t('wp11.secrets.policyNoAutoSync')}</span>
        </div>
        <div className="wp11-banner__row">
          <ShieldCheck size={14} aria-hidden="true" />
          <span>{t('wp11.secrets.policyAuthorizedOnly')}</span>
        </div>
        <div className="wp11-banner__row">
          <ShieldAlert size={14} aria-hidden="true" />
          <span>{t('wp11.secrets.policyRevocation')}</span>
        </div>
      </details>

      <div
        className={`wp11-banner ${
          canUseLoopback ? 'wp11-banner--ok' : 'wp11-banner--danger wp11-disabled-panel'
        }`}
        data-testid="wp11-loopback-status"
      >
        <span>
          {canUseLoopback ? t('wp11.secrets.loopbackReady') : t('wp11.secrets.loopbackUnsupported')}
        </span>
      </div>

      {error ? <div className="field-error">{error}</div> : null}
      {statusNotice ? <div className="wp11-banner wp11-banner--ok">{statusNotice}</div> : null}

      {sealFormMode !== 'closed' && canUseLoopback ? (
        <SecretBundleSealForm
          mode={sealFormMode}
          rekeyTarget={rekeyTarget}
          scopeType={scopeType}
          scopeId={scopeId}
          entryName={entryName}
          entryKind={entryKind}
          entryValue={entryValue}
          recipientDeviceId={recipientDeviceId}
          recipientX25519Key={recipientX25519Key}
          activeDevices={activeDevices}
          hosts={hosts}
          profiles={profiles}
          busy={sealBusy}
          onChangeScopeType={(next, fallback) => {
            setScopeType(next);
            setScopeId(fallback);
          }}
          onChangeScopeId={setScopeId}
          onChangeEntryName={setEntryName}
          onChangeEntryKind={setEntryKind}
          onChangeEntryValue={setEntryValue}
          onChangeRecipientDeviceId={setRecipientDeviceId}
          onChangeRecipientKey={setRecipientX25519Key}
          onCancel={closeSealForm}
          onSubmit={() => void handleSealSubmit()}
        />
      ) : null}

      {unsealSummary ? (
        <div className="wp11-detail-box" data-testid="wp11-unseal-summary">
          <div className="canvas-row__head">
            <span className="canvas-row__title">{t('wp11.secrets.unsealResultTitle')}</span>
            <code className="canvas-code">{unsealSummary.bundleId}</code>
            <span className="canvas-chip canvas-chip--ok">
              {t('wp11.secrets.revEpoch', {
                rev: unsealSummary.revision,
                epoch: unsealSummary.keyEpoch,
              })}
            </span>
          </div>
          <div className="wp11-kv">
            {unsealSummary.entrySummaries.map((entry) => (
              <span className="canvas-chip" key={`${entry.kind}:${entry.name}`}>
                {t('wp11.secrets.unsealEntrySummary', {
                  name: entry.name,
                  kind: entry.kind,
                  length: entry.valueLength,
                })}
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {bundles.length === 0 ? (
        <p className="canvas-note">{t('wp11.secrets.empty')}</p>
      ) : (
        <div className="canvas-list">
          {bundles.map((bundle) => {
            const expanded = expandedId === bundle.bundleId;
            const detail = detailsById[bundle.bundleId];
            return (
              <article className="canvas-row" key={bundle.bundleId}>
                <div className="canvas-row__main">
                  <div className="canvas-row__head">
                    <code className="canvas-code">{bundle.bundleId}</code>
                    <span className="canvas-chip canvas-chip--accent">
                      {describeSecretScope(bundle.scopeType, bundle.scopeId, hosts, profiles)}
                    </span>
                    <span className="canvas-chip">
                      {t('wp11.secrets.revEpoch', {
                        rev: bundle.currentRevision,
                        epoch: bundle.currentKeyEpoch,
                      })}
                    </span>
                    <span className="canvas-chip canvas-chip--ok">
                      {t('wp11.secrets.recipientsCount', { count: bundle.recipientCount })}
                    </span>
                  </div>
                  <p className="canvas-row__meta">
                    {t('wp11.secrets.createdAt', { time: formatRelative(bundle.createdAt) })}
                  </p>
                  {expanded ? (
                    <div className="wp11-detail-box">
                      <div className="wp11-kv">
                        <span>{t('wp11.secrets.detailSender')}:</span>
                        <code className="canvas-code">{bundle.senderDeviceId}</code>
                        <span>{t('wp11.secrets.detailFingerprint')}:</span>
                        <code className="canvas-code">{shortDigest(bundle.senderKeyFingerprint, 12, 8)}</code>
                        <span>{t('wp11.secrets.detailCipherDigest')}:</span>
                        <code className="canvas-code">{shortDigest(bundle.ciphertextSha256, 12, 8)}</code>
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
                            {recipient.recipientKeyEpoch > 0 ? ` (e${recipient.recipientKeyEpoch})` : ''}
                          </code>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
                <div className="canvas-row__actions">
                  <button type="button" className="button button--small button--ghost" onClick={() => void handleToggleDetail(bundle.bundleId)}>
                    {expanded ? <ChevronUp size={11} aria-hidden="true" /> : <ChevronDown size={11} aria-hidden="true" />}
                    <span>{expanded ? t('wp11.secrets.detailHide') : t('wp11.secrets.detailToggle')}</span>
                  </button>
                  <button
                    type="button"
                    className="button button--small button--ghost"
                    disabled={!canUseLoopback}
                    title={canUseLoopback ? t('wp11.secrets.actionRekey') : t('wp11.secrets.loopbackUnsupported')}
                    onClick={() => openRekeySealForm(bundle)}
                  >
                    <RotateCcw size={11} aria-hidden="true" />
                    <span>{t('wp11.secrets.actionRekey')}</span>
                  </button>
                  <button
                    type="button"
                    className="button button--small"
                    disabled={!canUseLoopback || unsealBusyId === bundle.bundleId}
                    title={canUseLoopback ? t('wp11.secrets.keysOnlyLabel') : t('wp11.secrets.loopbackUnsupported')}
                    onClick={() => void handleVerifyUnseal(bundle)}
                  >
                    {unsealBusyId === bundle.bundleId ? <Spinner size={11} /> : <Eye size={11} aria-hidden="true" />}
                    <span>{unsealBusyId === bundle.bundleId ? t('wp11.secrets.unsealBusy') : t('wp11.secrets.actionUnseal')}</span>
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <div className="wp11-detail-box" data-testid="wp11-secret-audit">
        <div className="canvas-card__head">
          <div className="canvas-card__title-group">
            <KeyRound size={13} aria-hidden="true" />
            <h3 className="nodes-pairing-box__title">{t('wp11.secrets.auditTitle')}</h3>
          </div>
          {isAdmin ? (
            <div className="canvas-card__actions">
              <button
                type="button"
                className={`button button--small ${auditOnlySecrets ? 'button--accent' : 'button--ghost'}`}
                onClick={() => setAuditOnlySecrets(true)}
              >
                <span>{t('wp11.secrets.auditFilterSecrets', { count: secretAuditCount })}</span>
              </button>
              <button
                type="button"
                className={`button button--small ${!auditOnlySecrets ? 'button--accent' : 'button--ghost'}`}
                onClick={() => setAuditOnlySecrets(false)}
              >
                <span>{t('wp11.secrets.auditFilterAll', { count: audit.length })}</span>
              </button>
            </div>
          ) : null}
        </div>
        <p className="canvas-note">{t('wp11.secrets.auditRedactionNote')}</p>
        {!isAdmin ? (
          <p className="canvas-note">{t('wp11.secrets.auditAdminOnly')}</p>
        ) : visibleAudit.length === 0 ? (
          <p className="canvas-note">{t('wp11.secrets.auditEmpty')}</p>
        ) : (
          <ol className="wp11-audit-list">
            {visibleAudit.map((entry) => {
              const scopeLabel = auditScopeLabel(entry, hosts);
              return (
                <li className="canvas-row" key={entry.id}>
                  <span className="canvas-chip">{auditActionLabel(entry.action)}</span>
                  <span className={auditResultTone(entry.result)}>{entry.result}</span>
                  {entry.requestId ? (
                    <code className="canvas-code">{entry.requestId}</code>
                  ) : null}
                  {entry.deviceId ? (
                    <code className="canvas-code">{entry.deviceId}</code>
                  ) : null}
                  {scopeLabel ? <span className="canvas-note">{scopeLabel}</span> : null}
                  <span className="canvas-row__aside">{formatRelative(entry.at)}</span>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </section>
  );
}
