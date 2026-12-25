import { useEffect, useState } from 'react';
import { useT } from '../../i18n/store';
import '../../i18n/recapCatalogs';
import '../../i18n/recapMirrorCatalogs';
import { api, type HostProviderCapability, type ModelInfo } from '../../lib/api';
import type { RecapDirectModelSettings, RecapSettings } from '../../lib/api/recap';
import {
  recapMirrorApi,
  type DirectModelValidationResult,
  type MirrorSyncAllResult,
  type MirrorValidationResult,
  type RecapMirrorConfig,
  type SafeDirectModelEndpoint,
} from '../../lib/api/recapMirror';
import { RecapCliModelCombobox } from './RecapCliModelCombobox';

export interface RecapMirrorAndExecutorSettingsProps {
  draft: RecapSettings;
  onDraftChange: (next: RecapSettings) => void;
  hosts?: ReadonlyArray<{ id: string; name: string }>;
  autoLoad?: boolean;
  initialMirrorConfig?: RecapMirrorConfig;
  initialMirrorValidation?: MirrorValidationResult | null;
  initialSyncResult?: MirrorSyncAllResult | null;
  initialEndpoints?: SafeDirectModelEndpoint[];
  initialDirectModelValidation?: DirectModelValidationResult | null;
  initialProviderCapabilities?: readonly HostProviderCapability[];
  initialHostModels?: readonly ModelInfo[];
  defaultCliModelMenuOpen?: boolean;
}

const EMPTY_DM: RecapDirectModelSettings = {
  endpointId: null,
  microEndpointId: null,
  microModel: null,
  synthesisEndpointId: null,
  synthesisModel: null,
};

function modelsForEndpoint(
  endpoints: SafeDirectModelEndpoint[],
  endpointId: string | null | undefined,
): string[] {
  if (!endpointId) return [];
  const ep = endpoints.find((item) => item.id === endpointId);
  return ep ? ep.models.map((m) => m.modelId) : [];
}

export function RecapMirrorAndExecutorSettings({
  draft,
  onDraftChange,
  hosts = [],
  autoLoad = true,
  initialMirrorConfig = { enabled: false, rootDir: null, updatedAt: null },
  initialMirrorValidation = null,
  initialSyncResult = null,
  initialEndpoints = [],
  initialDirectModelValidation = null,
  initialProviderCapabilities = [],
  initialHostModels = [],
  defaultCliModelMenuOpen = false,
}: RecapMirrorAndExecutorSettingsProps) {
  const { t } = useT();
  const [mirrorConfig, setMirrorConfig] = useState<RecapMirrorConfig>(initialMirrorConfig);
  const [mirrorValidation, setMirrorValidation] = useState<MirrorValidationResult | null>(initialMirrorValidation);
  const [mirrorMsg, setMirrorMsg] = useState<string | null>(null);
  const [mirrorErr, setMirrorErr] = useState<string | null>(null);
  const [validatingMirror, setValidatingMirror] = useState(false);
  const [savingMirror, setSavingMirror] = useState(false);
  const [syncingMirror, setSyncingMirror] = useState(false);
  const [syncResult, setSyncResult] = useState<MirrorSyncAllResult | null>(initialSyncResult);

  const [endpoints, setEndpoints] = useState<SafeDirectModelEndpoint[]>(initialEndpoints);
  const [dmValidation, setDmValidation] = useState<DirectModelValidationResult | null>(initialDirectModelValidation);
  const [checkingDm, setCheckingDm] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [providerCapabilities, setProviderCapabilities] = useState<readonly HostProviderCapability[]>(
    initialProviderCapabilities,
  );
  const [hostModels, setHostModels] = useState<readonly ModelInfo[]>(initialHostModels);

  const effectiveCliHostId = draft.cliHostId || hosts[0]?.id || null;

  useEffect(() => {
    if (!autoLoad) return;
    let active = true;
    Promise.all([
      recapMirrorApi.getMirrorConfig(),
      recapMirrorApi.listDirectModelEndpoints(),
    ])
      .then(([cfg, eps]) => {
        if (!active) return;
        setMirrorConfig(cfg.config);
        setEndpoints(eps.endpoints);
      })
      .catch(() => {
        if (active) setLoadErr(t('recap.mirror.loadError'));
      });
    return () => {
      active = false;
    };
  }, [autoLoad, t]);

  useEffect(() => {
    if (!autoLoad || draft.executorKind !== 'cli-agent') return;
    let active = true;
    void api
      .providerCapabilities(effectiveCliHostId ?? undefined)
      .then((res) => {
        if (active) setProviderCapabilities(res.providers ?? []);
      })
      .catch(() => {
        if (active) setProviderCapabilities([]);
      });
    return () => {
      active = false;
    };
  }, [autoLoad, draft.executorKind, effectiveCliHostId]);

  useEffect(() => {
    if (!autoLoad || draft.executorKind !== 'cli-agent' || draft.cliProvider !== 'codex' || !effectiveCliHostId) {
      return;
    }
    let active = true;
    void api
      .models(effectiveCliHostId)
      .then((res) => {
        if (active) setHostModels(res.models ?? []);
      })
      .catch(() => {
        if (active) setHostModels([]);
      });
    return () => {
      active = false;
    };
  }, [autoLoad, draft.executorKind, draft.cliProvider, effectiveCliHostId]);

  const dm: RecapDirectModelSettings = draft.directModel ?? EMPTY_DM;
  const microEndpointId = dm.microEndpointId || dm.endpointId;
  const synthesisEndpointId = dm.synthesisEndpointId || dm.endpointId;
  const microModels = modelsForEndpoint(endpoints, microEndpointId);
  const synthesisModels = modelsForEndpoint(endpoints, synthesisEndpointId);

  const patchDirectModel = (patch: Partial<RecapDirectModelSettings>) => {
    onDraftChange({ ...draft, directModel: { ...dm, ...patch } });
    setDmValidation(null);
  };

  const handleValidateMirror = async () => {
    setValidatingMirror(true);
    setMirrorMsg(null);
    setMirrorErr(null);
    try {
      const res = await recapMirrorApi.validateMirrorRoot(mirrorConfig.rootDir ?? '');
      setMirrorValidation(res);
    } catch (err) {
      const message = err instanceof Error ? err.message : t('recap.mirror.saveError');
      setMirrorValidation({ valid: false, code: 'invalid_mirror_root', error: message });
    } finally {
      setValidatingMirror(false);
    }
  };

  const handleSaveMirror = async () => {
    setSavingMirror(true);
    setMirrorMsg(null);
    setMirrorErr(null);
    try {
      const res = await recapMirrorApi.saveMirrorConfig({
        enabled: mirrorConfig.enabled,
        rootDir: mirrorConfig.rootDir?.trim() || null,
      });
      setMirrorConfig(res.config);
      setMirrorValidation(res.validation);
      setMirrorMsg(t('recap.mirror.saved'));
    } catch (err) {
      setMirrorErr(err instanceof Error ? err.message : t('recap.mirror.saveError'));
    } finally {
      setSavingMirror(false);
    }
  };

  const handleSyncAll = async () => {
    setSyncingMirror(true);
    setMirrorMsg(null);
    setMirrorErr(null);
    try {
      const res = await recapMirrorApi.syncAllMirror(mirrorConfig.rootDir?.trim() || undefined);
      setSyncResult(res);
    } catch (err) {
      setMirrorErr(err instanceof Error ? err.message : t('recap.mirror.syncError'));
    } finally {
      setSyncingMirror(false);
    }
  };

  const handleCheckDirectModel = async () => {
    setCheckingDm(true);
    try {
      const res = await recapMirrorApi.validateDirectModelConfig(dm);
      setDmValidation(res);
    } catch (err) {
      const message = err instanceof Error ? err.message : t('recap.mirror.availabilityFail');
      setDmValidation({
        available: false,
        errors: [{ code: 'validation_failed', field: 'directModel', message }],
      });
    } finally {
      setCheckingDm(false);
    }
  };

  return (
    <div className="recap-scope-picker" data-recap-mirror-executor-settings="true">
      {loadErr ? <div className="recap-scope-error" role="alert">{loadErr}</div> : null}

      <section className="recap-scope-section" data-recap-executor-section="true">
        <h4 className="recap-scope-title">{t('recap.mirror.executorHeading')}</h4>
        <div className="recap-scope-segmented" role="group" aria-label={t('recap.mirror.executorHeading')}>
          <button
            type="button"
            className={`recap-scope-mode-btn${draft.executorKind === 'cli-agent' ? ' recap-scope-mode-btn--active' : ''}`}
            data-recap-executor-toggle="cli-agent"
            aria-pressed={draft.executorKind === 'cli-agent'}
            onClick={() => onDraftChange({ ...draft, executorKind: 'cli-agent' })}
          >
            {t('recap.mirror.executorCliAgent')}
          </button>
          <button
            type="button"
            className={`recap-scope-mode-btn${draft.executorKind === 'direct-model' ? ' recap-scope-mode-btn--active' : ''}`}
            data-recap-executor-toggle="direct-model"
            aria-pressed={draft.executorKind === 'direct-model'}
            onClick={() => onDraftChange({ ...draft, executorKind: 'direct-model' })}
          >
            {t('recap.mirror.executorDirectModel')}
          </button>
        </div>

        {draft.executorKind === 'direct-model' ? (
          <div className="recap-scope-section" data-recap-direct-model-panel="true">
            <span className="recap-scope-muted">{t('recap.mirror.directModelHint')}</span>
            {endpoints.length === 0 ? (
              <span className="recap-scope-muted" data-recap-dm-empty="true">{t('recap.mirror.endpointEmpty')}</span>
            ) : null}

            <div className="recap-scope-grid">
              <label className="recap-scope-field">
                <span className="recap-scope-label">{t('recap.mirror.endpointLabel')}</span>
                <select
                  className="recap-scope-input"
                  data-recap-dm-endpoint="true"
                  value={dm.endpointId ?? ''}
                  onChange={(e) => patchDirectModel({ endpointId: e.target.value || null })}
                >
                  <option value="">{t('recap.mirror.endpointPlaceholder')}</option>
                  {endpoints.map((ep) => (
                    <option key={ep.id} value={ep.id}>
                      {ep.displayName}{ep.available ? '' : ` ${t('recap.mirror.endpointUnavailable')}`}
                    </option>
                  ))}
                </select>
              </label>

              <label className="recap-scope-field">
                <span className="recap-scope-label">{t('recap.mirror.microEndpointLabel')}</span>
                <select
                  className="recap-scope-input"
                  data-recap-dm-micro-endpoint="true"
                  value={dm.microEndpointId ?? ''}
                  onChange={(e) => patchDirectModel({ microEndpointId: e.target.value || null })}
                >
                  <option value="">{t('recap.mirror.microEndpointSame')}</option>
                  {endpoints.map((ep) => (
                    <option key={ep.id} value={ep.id}>{ep.displayName}</option>
                  ))}
                </select>
              </label>

              <label className="recap-scope-field">
                <span className="recap-scope-label">{t('recap.mirror.microModelLabel')}</span>
                <input
                  type="text"
                  list="recap-dm-micro-models"
                  className="recap-scope-input"
                  data-recap-dm-micro-model="true"
                  placeholder={t('recap.mirror.microModelPlaceholder')}
                  value={dm.microModel ?? ''}
                  onChange={(e) => patchDirectModel({ microModel: e.target.value || null })}
                />
                <datalist id="recap-dm-micro-models">
                  {microModels.map((id) => <option key={id} value={id} />)}
                </datalist>
              </label>

              <label className="recap-scope-field">
                <span className="recap-scope-label">{t('recap.mirror.synthesisEndpointLabel')}</span>
                <select
                  className="recap-scope-input"
                  data-recap-dm-synthesis-endpoint="true"
                  value={dm.synthesisEndpointId ?? ''}
                  onChange={(e) => patchDirectModel({ synthesisEndpointId: e.target.value || null })}
                >
                  <option value="">{t('recap.mirror.synthesisEndpointSame')}</option>
                  {endpoints.map((ep) => (
                    <option key={ep.id} value={ep.id}>{ep.displayName}</option>
                  ))}
                </select>
              </label>

              <label className="recap-scope-field">
                <span className="recap-scope-label">{t('recap.mirror.synthesisModelLabel')}</span>
                <input
                  type="text"
                  list="recap-dm-synthesis-models"
                  className="recap-scope-input"
                  data-recap-dm-synthesis-model="true"
                  placeholder={t('recap.mirror.synthesisModelPlaceholder')}
                  value={dm.synthesisModel ?? ''}
                  onChange={(e) => patchDirectModel({ synthesisModel: e.target.value || null })}
                />
                <datalist id="recap-dm-synthesis-models">
                  {synthesisModels.map((id) => <option key={id} value={id} />)}
                </datalist>
              </label>
            </div>

            <div className="recap-meta-row">
              <button
                type="button"
                className="recap-btn"
                data-recap-dm-check="true"
                disabled={checkingDm}
                onClick={() => void handleCheckDirectModel()}
              >
                {checkingDm ? t('recap.mirror.checking') : t('recap.mirror.checkAvailabilityBtn')}
              </button>
              {dmValidation ? (
                <span
                  className={`recap-scope-badge ${dmValidation.available ? 'recap-scope-badge--collected' : 'recap-scope-badge--error'}`}
                  data-recap-dm-status={dmValidation.available ? 'ready' : 'error'}
                >
                  {dmValidation.available ? t('recap.mirror.availabilityOk') : t('recap.mirror.availabilityFail')}
                </span>
              ) : null}
              <span className="recap-scope-muted">{t('recap.mirror.usageNote')}</span>
            </div>
            {dmValidation && !dmValidation.available && dmValidation.errors.length > 0 ? (
              <ul className="recap-scope-list" data-recap-dm-errors="true">
                {dmValidation.errors.map((issue, idx) => (
                  <li key={`${issue.code}-${idx}`} className="recap-scope-error">{issue.message}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : (
          <div className="recap-scope-section" data-recap-cli-agent-panel="true">
            <RecapCliModelCombobox
              provider={draft.cliProvider}
              hostId={effectiveCliHostId}
              value={draft.cliModel}
              onChange={(nextModel) => onDraftChange({ ...draft, cliModel: nextModel })}
              providerCapabilities={providerCapabilities}
              hostModels={hostModels}
              defaultOpen={defaultCliModelMenuOpen}
            />
          </div>
        )}
      </section>

      <section className="recap-scope-section" data-recap-mirror-section="true">
        <h4 className="recap-scope-title">{t('recap.mirror.heading')}</h4>
        <span className="recap-scope-muted">{t('recap.mirror.hint')}</span>

        <label className="recap-scope-check">
          <input
            type="checkbox"
            data-recap-mirror-enabled="true"
            checked={mirrorConfig.enabled}
            onChange={(e) => setMirrorConfig({ ...mirrorConfig, enabled: e.target.checked })}
          />
          <span>{t('recap.mirror.enableLabel')}</span>
        </label>

        <label className="recap-scope-field">
          <span className="recap-scope-label">{t('recap.mirror.pathLabel')}</span>
          <input
            type="text"
            className="recap-scope-input"
            data-recap-mirror-path="true"
            placeholder={t('recap.mirror.pathPlaceholder')}
            value={mirrorConfig.rootDir ?? ''}
            onChange={(e) => {
              setMirrorConfig({ ...mirrorConfig, rootDir: e.target.value || null });
              setMirrorValidation(null);
            }}
          />
        </label>

        <div className="recap-meta-row">
          <button
            type="button"
            className="recap-btn"
            data-recap-mirror-validate="true"
            disabled={validatingMirror || !mirrorConfig.rootDir?.trim()}
            onClick={() => void handleValidateMirror()}
          >
            {validatingMirror ? t('recap.mirror.validating') : t('recap.mirror.validateBtn')}
          </button>
          <button
            type="button"
            className="recap-btn"
            data-recap-mirror-save="true"
            disabled={savingMirror}
            onClick={() => void handleSaveMirror()}
          >
            {savingMirror ? t('recap.mirror.saving') : t('recap.mirror.saveBtn')}
          </button>
          <button
            type="button"
            className="recap-btn recap-btn--primary"
            data-recap-mirror-sync-all="true"
            disabled={syncingMirror || !mirrorConfig.rootDir?.trim()}
            onClick={() => void handleSyncAll()}
          >
            {syncingMirror ? t('recap.mirror.syncing') : t('recap.mirror.syncAllBtn')}
          </button>
        </div>

        {mirrorValidation ? (
          <div
            className={mirrorValidation.valid ? 'recap-scope-badge recap-scope-badge--collected' : 'recap-scope-error'}
            data-recap-mirror-validation={mirrorValidation.valid ? 'valid' : 'invalid'}
            role={mirrorValidation.valid ? 'status' : 'alert'}
          >
            {mirrorValidation.valid
              ? t('recap.mirror.validOk', { path: mirrorValidation.realRootDir })
              : t('recap.mirror.validFail', { code: mirrorValidation.code, error: mirrorValidation.error })}
          </div>
        ) : null}
        {mirrorMsg ? <span className="recap-scope-muted">{mirrorMsg}</span> : null}
        {mirrorErr ? <span className="recap-scope-error" role="alert">{mirrorErr}</span> : null}

        {syncResult ? (
          <div className="recap-scope-section" data-recap-mirror-sync-result="true">
            <span className="recap-scope-muted">
              {t('recap.mirror.syncSummary', syncResult.totals)}
            </span>
            {syncResult.conflicts.length > 0 ? (
              <div className="recap-banner recap-banner--warn" data-recap-mirror-conflicts="true" role="alert">
                <strong>{t('recap.mirror.conflictsHeading')}</strong>
                <ul className="recap-scope-list">
                  {syncResult.conflicts.map((conflict) => (
                    <li key={`${conflict.periodKind}-${conflict.periodKey}`}>
                      {t('recap.mirror.conflictItem', {
                        periodKind: conflict.periodKind,
                        periodKey: conflict.periodKey,
                        path: conflict.relativePath,
                        reason: conflict.reason,
                      })}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {syncResult.errors.length > 0 ? (
              <div className="recap-banner recap-banner--error" data-recap-mirror-errors="true" role="alert">
                <strong>{t('recap.mirror.errorsHeading')}</strong>
                <ul className="recap-scope-list">
                  {syncResult.errors.map((entry, idx) => (
                    <li key={`${entry.periodKind}-${entry.periodKey}-${idx}`}>
                      {entry.periodKind}/{entry.periodKey}: {entry.error}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
      </section>
    </div>
  );
}
