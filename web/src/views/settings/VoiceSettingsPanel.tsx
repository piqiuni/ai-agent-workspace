import * as React from 'react';
import { useEffect, useState } from 'react';
import { Mic, Search, ShieldCheck, Trash2 } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import type {
  RelayStationSummary,
  VoiceBackend,
  VoiceCliProbeResult,
  VoiceDuplexSettingsPublic,
  VoiceSettingsPublic,
} from '../../lib/api';
import {
  DEFAULT_VOICE_SETTINGS,
  setVoiceSettingsStore,
  useVoiceSettings,
} from '../../lib/voiceSettingsStore';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';
import { VoiceDuplexSettingsSection } from './VoiceDuplexSettingsSection';
import { estimateVoiceModelResources } from './voiceModelEstimate';

export interface VoiceSettingsPanelProps {
  initialSettings?: VoiceSettingsPublic;
  initialProbe?: VoiceCliProbeResult | null;
  initialDuplexSettings?: VoiceDuplexSettingsPublic;
  initialRelayStations?: RelayStationSummary[];
  autoLoad?: boolean;
}

function errMsg(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

export function VoiceSettingsPanel({
  initialSettings,
  initialProbe = null,
  initialDuplexSettings,
  initialRelayStations,
  autoLoad = true,
}: VoiceSettingsPanelProps) {
  const { t } = useT();
  const storeSettings = useVoiceSettings(autoLoad && !initialSettings);
  const [draft, setDraft] = useState<VoiceSettingsPublic>(
    initialSettings ?? storeSettings ?? DEFAULT_VOICE_SETTINGS,
  );
  const [relayStations, setRelayStations] = useState<RelayStationSummary[]>(
    initialRelayStations ?? [],
  );
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [clearApiKey, setClearApiKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<VoiceCliProbeResult | null>(initialProbe);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!initialSettings) {
      setDraft(storeSettings);
    }
  }, [initialSettings, storeSettings]);

  useEffect(() => {
    if (!autoLoad || initialRelayStations) return;
    let active = true;
    void api
      .listRelayStations()
      .then((res) => {
        if (active) setRelayStations(res.stations);
      })
      .catch(() => {
        /* Manual STT URL/key fallback remains usable if relay listing fails. */
      });
    return () => {
      active = false;
    };
  }, [autoLoad, initialRelayStations]);

  const audioStations = relayStations.filter(
    (station) => !station.scopes || station.scopes.includes('audio'),
  );
  const linkedAccountId = draft.providerAccountId ?? '';
  const modelEstimate = estimateVoiceModelResources({
    backend: draft.backend,
    apiModel: draft.apiModel,
    localModelPath: draft.localModelPath,
  });

  const handleSave = async (event?: React.FormEvent) => {
    event?.preventDefault();
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const res = await api.updateVoiceSettings({
        enabled: draft.enabled,
        backend: draft.backend,
        language: draft.language,
        apiBaseUrl: draft.apiBaseUrl,
        apiModel: draft.apiModel,
        providerAccountId: draft.providerAccountId ?? null,
        apiKey: !draft.providerAccountId && apiKeyInput.trim() ? apiKeyInput.trim() : undefined,
        clearApiKey: !draft.providerAccountId && clearApiKey ? true : undefined,
        localCliPath: draft.localCliPath,
        localModelPath: draft.localModelPath,
        localExtraArgs: draft.localExtraArgs,
      });
      setDraft(res.settings);
      setVoiceSettingsStore(res.settings);
      setApiKeyInput('');
      setClearApiKey(false);
      setNotice(t('settings.voice.savedNotice'));
    } catch (cause) {
      setError(errMsg(cause, t('settings.voice.error.save')));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async () => {
    const nextEnabled = !draft.enabled;
    const optimistic = { ...draft, enabled: nextEnabled };
    setDraft(optimistic);
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const res = await api.updateVoiceSettings({ enabled: nextEnabled });
      setDraft(res.settings);
      setVoiceSettingsStore(res.settings);
      setNotice(
        res.settings.enabled
          ? t('settings.voice.enabledNotice')
          : t('settings.voice.disabledNotice'),
      );
    } catch (cause) {
      setDraft(draft);
      setError(errMsg(cause, t('settings.voice.error.save')));
    } finally {
      setSaving(false);
    }
  };

  const handleProbe = async () => {
    setProbing(true);
    setError('');
    try {
      const res = await api.probeVoiceCli({
        localCliPath: draft.localCliPath || undefined,
        localModelPath: draft.localModelPath || undefined,
      });
      setProbe(res.probe);
    } catch (cause) {
      setError(errMsg(cause, t('settings.voice.error.probe')));
    } finally {
      setProbing(false);
    }
  };

  return (
    <section className="settings-section" data-settings-section="voice-input">
      <div className="settings-section-head">
        <Mic size={14} aria-hidden="true" />
        <h3 className="settings-section-title">{t('settings.voice.heading')}</h3>
      </div>

      <form className="voice-settings-card" onSubmit={(e) => void handleSave(e)}>
        <div className="settings-pref-row">
          <span className="settings-pref-label">{t('settings.voice.enableLabel')}</span>
          <button
            type="button"
            className={`toggle${draft.enabled ? ' is-on' : ''}`}
            aria-pressed={draft.enabled}
            aria-label={t('settings.voice.enableToggle')}
            data-voice-optin-toggle="true"
            disabled={saving}
            onClick={() => void handleToggleEnabled()}
          >
            <span className="toggle-knob" aria-hidden="true" />
          </button>
        </div>

        <p className="voice-settings-note" role="note" data-voice-no-autodownload="true">
          <ShieldCheck size={12} aria-hidden="true" /> {t('settings.voice.privacyNote')}
        </p>

        <fieldset
          className={`voice-duplex-children${draft.enabled ? '' : ' is-disabled'}`}
          disabled={!draft.enabled}
        >
        <div className="voice-settings-grid">
          <label className="voice-settings-field">
            <span>{t('settings.voice.backendLabel')}</span>
            <select
              aria-label={t('settings.voice.backendLabel')}
              value={draft.backend}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, backend: e.target.value as VoiceBackend }))
              }
            >
              <option value="api">{t('settings.voice.backendApi')}</option>
              <option value="local-cli">{t('settings.voice.backendLocalCli')}</option>
              <option value="browser">{t('settings.voice.backendBrowser')}</option>
            </select>
          </label>

          <label className="voice-settings-field">
            <span>{t('settings.voice.languageLabel')}</span>
            <select
              aria-label={t('settings.voice.languageLabel')}
              value={draft.language}
              onChange={(e) => setDraft((prev) => ({ ...prev, language: e.target.value }))}
            >
              <option value="auto">{t('settings.voice.langAuto')}</option>
              <option value="zh">{t('settings.voice.langZh')}</option>
              <option value="en">{t('settings.voice.langEn')}</option>
            </select>
          </label>
        </div>

        {draft.backend === 'api' ? (
          <>
            <label className="voice-settings-field">
              <span>{t('settings.voice.providerAccountLabel')}</span>
              <select
                aria-label={t('settings.voice.providerAccountLabel')}
                data-voice-provider-account-select="true"
                value={linkedAccountId}
                onChange={(e) => {
                  const accountId = e.target.value;
                  if (!accountId) {
                    setDraft((prev) => ({ ...prev, providerAccountId: null }));
                    return;
                  }
                  const station = audioStations.find((item) => item.id === accountId);
                  setApiKeyInput('');
                  setClearApiKey(false);
                  setDraft((prev) => ({
                    ...prev,
                    providerAccountId: accountId,
                    apiBaseUrl: station ? station.codexUrl : prev.apiBaseUrl,
                  }));
                }}
              >
                <option value="">{t('settings.voice.providerAccountManual')}</option>
                {audioStations.map((station) => (
                  <option key={station.id} value={station.id}>
                    {station.name} ({station.maskedApiKey})
                  </option>
                ))}
              </select>
            </label>

            <div className="voice-settings-grid">
              <label className="voice-settings-field">
                <span>{t('settings.voice.apiBaseUrl')}</span>
                <input
                  type="url"
                  value={draft.apiBaseUrl}
                  placeholder={t('settings.voice.apiBaseUrlPlaceholder')}
                  onChange={(e) => setDraft((prev) => ({ ...prev, apiBaseUrl: e.target.value }))}
                />
              </label>
              <label className="voice-settings-field">
                <span>{t('settings.voice.apiModel')}</span>
                <input
                  type="text"
                  value={draft.apiModel}
                  placeholder={t('settings.voice.apiModelPlaceholder')}
                  onChange={(e) => setDraft((prev) => ({ ...prev, apiModel: e.target.value }))}
                />
              </label>
            </div>

            {linkedAccountId ? (
              <p className="voice-settings-note">
                {t('settings.voice.providerAccountLinkedNote')}
              </p>
            ) : (
              <label className="voice-settings-field">
                <span>{t('settings.voice.apiKeyLabel')}</span>
                <div className="voice-settings-key-row">
                  <input
                    type="password"
                    autoComplete="off"
                    value={apiKeyInput}
                    placeholder={
                      draft.apiKeyConfigured && !clearApiKey
                        ? t('settings.voice.apiKeyConfiguredPlaceholder')
                        : t('settings.voice.apiKeyEmptyPlaceholder')
                    }
                    onChange={(e) => {
                      setApiKeyInput(e.target.value);
                      setClearApiKey(false);
                    }}
                  />
                  {draft.apiKeyConfigured && !clearApiKey ? (
                    <button
                      type="button"
                      className="button button--ghost button--small"
                      onClick={() => {
                        setClearApiKey(true);
                        setApiKeyInput('');
                      }}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                      <span>{t('settings.voice.clearApiKey')}</span>
                    </button>
                  ) : null}
                </div>
              </label>
            )}
          </>
        ) : null}

        {draft.backend === 'local-cli' ? (
          <>
            <div className="voice-settings-grid">
              <label className="voice-settings-field">
                <span>{t('settings.voice.localCliPath')}</span>
                <input
                  type="text"
                  value={draft.localCliPath}
                  placeholder={t('settings.voice.localCliPlaceholder')}
                  onChange={(e) => setDraft((prev) => ({ ...prev, localCliPath: e.target.value }))}
                />
              </label>
              <label className="voice-settings-field">
                <span>{t('settings.voice.localModelPath')}</span>
                <input
                  type="text"
                  value={draft.localModelPath}
                  placeholder={t('settings.voice.localModelPlaceholder')}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, localModelPath: e.target.value }))
                  }
                />
              </label>
            </div>

            <label className="voice-settings-field">
              <span>{t('settings.voice.localExtraArgs')}</span>
              <input
                type="text"
                value={draft.localExtraArgs}
                placeholder={t('settings.voice.localExtraArgsPlaceholder')}
                onChange={(e) => setDraft((prev) => ({ ...prev, localExtraArgs: e.target.value }))}
              />
            </label>

            {probe ? (
              <div className="voice-settings-probe" data-voice-probe-result="true">
                <div>
                  <strong>{t('settings.voice.probeCliLabel')}:</strong>{' '}
                  <code>{probe.detectedCliPath ?? t('settings.voice.probeNotFound')}</code>
                </div>
                {probe.modelPath ? (
                  <div>
                    <strong>{t('settings.voice.probeModelLabel')}:</strong>{' '}
                    <code>
                      {probe.modelExists
                        ? t('settings.voice.probeModelFound')
                        : t('settings.voice.probeModelMissing')}
                    </code>
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        ) : null}

        </fieldset>

        <div className="voice-resources-card" data-testid="voice-model-resources">
          <div className="voice-resources-card__head">
            <span>{t('settings.voice.resourcesHeading')}</span>
          </div>
          <div className="voice-resources-card__grid">
            <div className="voice-resources-card__item">
              <span className="voice-resources-card__label">{t('settings.voice.resourcesModel')}</span>
              <strong className="voice-resources-card__value">{modelEstimate.modelName}</strong>
            </div>
            <div className="voice-resources-card__item">
              <span className="voice-resources-card__label">{t('settings.voice.resourcesRam')}</span>
              <strong className="voice-resources-card__value">
                {modelEstimate.kind === 'cloud'
                  ? t('settings.voice.resourcesCloud')
                  : modelEstimate.kind === 'browser'
                    ? t('settings.voice.resourcesBrowser')
                    : modelEstimate.ramEstimate ?? t('settings.voice.resourcesUnknownLocal')}
              </strong>
            </div>
            <div className="voice-resources-card__item">
              <span className="voice-resources-card__label">{t('settings.voice.resourcesDisk')}</span>
              <strong className="voice-resources-card__value">
                {modelEstimate.kind === 'cloud'
                  ? '0 MB'
                  : modelEstimate.kind === 'browser'
                    ? '0 MB'
                    : modelEstimate.diskEstimate ?? t('settings.voice.resourcesUnknownLocal')}
              </strong>
            </div>
          </div>
        </div>

        {error ? <div className="git-wt-error" role="alert">{error}</div> : null}
        {notice ? <div className="git-wt-notice" role="status">{notice}</div> : null}

        <div className="voice-settings-actions">
          {draft.backend === 'local-cli' ? (
            <button
              type="button"
              className="button button--ghost button--small"
              disabled={probing || !draft.enabled}
              data-voice-probe-btn="true"
              onClick={() => void handleProbe()}
            >
              {probing ? <Spinner size={12} /> : <Search size={12} aria-hidden="true" />}
              <span>{t('settings.voice.probeButton')}</span>
            </button>
          ) : null}
          <button
            type="submit"
            className="button button--accent button--small"
            disabled={saving || !draft.enabled}
            data-voice-save-btn="true"
          >
            {saving ? <Spinner size={12} /> : null}
            <span>{t('common.action.save')}</span>
          </button>
        </div>
      </form>

      <VoiceDuplexSettingsSection
        initialSettings={initialDuplexSettings}
        initialRelayStations={initialRelayStations ?? relayStations}
        autoLoad={autoLoad}
      />
    </section>
  );
}
