import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  KeyRound, Lock, RefreshCw, ShieldAlert, ShieldCheck, Upload,
} from 'lucide-react';
import {
  api, ApiError,
  type DeviceAuditEntry, type DeviceRecord, type Host,
  type OwnerSecretBundleDetail, type OwnerSecretBundleSummary,
  type ProfileV1, type SecretBundleScopeType, type User,
} from '../../lib/api';
import { desktopBridge, type SecretBundleFetchUnsealResult } from '../../lib/desktop';
import { auditScopeLabel, boundedDeviceAudit } from '../../lib/devicePairing';
import { formatRelative, shortId } from '../../lib/format';
import {
  activeAuthorizedDevices, buildSealUploadPayloadInputs,
  filterSecretBundleAudit, isSecretBundleAuditAction,
} from '../../lib/wp11ProfilesModel';
import {
  findSecretBundleAgentPreset,
  inferSecretBundleAgent,
  type SecretBundleAgentId,
} from '../../lib/secretBundleAgents';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/wp11SyncCatalogs';
import { SecretBundleAgentCards } from './SecretBundleAgentCards';
import { SecretBundleCardRow } from './SecretBundleCardRow';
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
  const [selectedAgent, setSelectedAgent] = useState<SecretBundleAgentId>('codex');
  const [rekeyTarget, setRekeyTarget] = useState<OwnerSecretBundleSummary | null>(null);
  const [scopeType, setScopeType] = useState<SecretBundleScopeType>('provider');
  const [scopeId, setScopeId] = useState('codex');
  const [entryName, setEntryName] = useState('OPENAI_API_KEY');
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

  const applyAgentPreset = (agentId: SecretBundleAgentId, openForm = false) => {
    setSelectedAgent(agentId);
    const preset = findSecretBundleAgentPreset(agentId);
    if (sealFormMode !== 'rekey') {
      if (agentId === 'custom' && profiles.length > 0) {
        setScopeType('profile');
        setScopeId(profiles[0]!.id);
      } else {
        setScopeType(preset.defaultScopeType);
        setScopeId(preset.defaultScopeId || profiles[0]?.id || hosts[0]?.id || 'custom');
      }
      setEntryName(preset.defaultEntryName);
      setEntryKind(preset.defaultEntryKind);
    }
    if (openForm && canUseLoopback) {
      clearSensitiveInputs();
      setError('');
      setStatusNotice('');
      setRekeyTarget(null);
      setRecipientDeviceId(activeDevices[0]?.id ?? '');
      setSealFormMode('create');
    }
  };

  const openCreateSealForm = () => {
    applyAgentPreset(selectedAgent, true);
  };

  const openRekeySealForm = (bundle: OwnerSecretBundleSummary) => {
    if (!canUseLoopback) return;
    clearSensitiveInputs();
    setError('');
    setStatusNotice('');
    setSelectedAgent(inferSecretBundleAgent(bundle));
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

      <SecretBundleAgentCards
        selectedAgent={selectedAgent}
        bundles={bundles}
        activeDevices={activeDevices}
        canUseLoopback={canUseLoopback}
        onSelectAgent={(agentId) => applyAgentPreset(agentId, false)}
        onSyncAgent={(agentId) => applyAgentPreset(agentId, true)}
      />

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
          selectedAgent={selectedAgent}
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
            <code className="canvas-code nodes-chip-truncate" title={unsealSummary.bundleId}>
              {shortId(unsealSummary.bundleId, 12)}
            </code>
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
          {bundles.map((bundle) => (
            <SecretBundleCardRow
              key={bundle.bundleId}
              bundle={bundle}
              detail={detailsById[bundle.bundleId]}
              expanded={expandedId === bundle.bundleId}
              hosts={hosts}
              profiles={profiles}
              canUseLoopback={canUseLoopback}
              unsealBusy={unsealBusyId === bundle.bundleId}
              onToggleDetail={(bundleId) => void handleToggleDetail(bundleId)}
              onRekey={openRekeySealForm}
              onVerifyUnseal={(item) => void handleVerifyUnseal(item)}
            />
          ))}
        </div>
      )}

      <details className="wp11-detail-box wp11-audit-disclosure" data-testid="wp11-secret-audit">
        <summary className="wp11-audit-disclosure__summary">
          <span className="canvas-card__title-group">
            <KeyRound size={13} aria-hidden="true" />
            <span className="nodes-pairing-box__title">{t('wp11.secrets.auditTitle')}</span>
          </span>
          <span className="canvas-chip">
            {t('shell.nodes.secrets.auditDisclosureCount', { count: visibleAudit.length })}
          </span>
        </summary>
        <div className="wp11-audit-disclosure__body">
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
                    <span className="canvas-chip nodes-chip-truncate">{auditActionLabel(entry.action)}</span>
                    <span className={`${auditResultTone(entry.result)} nodes-chip-truncate`}>{entry.result}</span>
                    {entry.requestId ? (
                      <code className="canvas-code nodes-chip-truncate" title={entry.requestId}>
                        {shortId(entry.requestId, 12)}
                      </code>
                    ) : null}
                    {entry.deviceId ? (
                      <code className="canvas-code nodes-chip-truncate" title={entry.deviceId}>
                        {shortId(entry.deviceId, 12)}
                      </code>
                    ) : null}
                    {scopeLabel ? <span className="canvas-note">{scopeLabel}</span> : null}
                    <span className="canvas-row__aside">{formatRelative(entry.at)}</span>
                  </li>
                );
              })}
            </ol>
          )}
        </div>
      </details>
    </section>
  );
}
