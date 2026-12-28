import * as React from 'react';
import { useEffect, useState } from 'react';
import { AudioLines, ShieldCheck, Trash2 } from 'lucide-react';
import {
  api,
  ApiError,
  type RelayStationSummary,
  type VoiceDuplexSettingsPublic,
  type VoiceTtsBackend,
  type VoiceTtsFormat,
} from '../../lib/api';
import {
  DEFAULT_VOICE_DUPLEX_SETTINGS,
  setVoiceDuplexSettingsStore,
  useVoiceDuplexSettings,
} from '../../lib/voiceDuplexStore';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

export interface VoiceDuplexSettingsSectionProps {
  initialSettings?: VoiceDuplexSettingsPublic;
  initialRelayStations?: RelayStationSummary[];
  autoLoad?: boolean;
}

function errorMessageOf(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

export function VoiceDuplexSettingsSection({
  initialSettings,
  initialRelayStations,
  autoLoad = true,
}: VoiceDuplexSettingsSectionProps) {
  const { t } = useT();
  const storeSettings = useVoiceDuplexSettings(autoLoad && !initialSettings);
  const [draft, setDraft] = useState<VoiceDuplexSettingsPublic>(
    initialSettings ?? storeSettings ?? DEFAULT_VOICE_DUPLEX_SETTINGS,
  );
  const [relayStations, setRelayStations] = useState<RelayStationSummary[]>(
    initialRelayStations ?? [],
  );
  const [ttsApiKeyInput, setTtsApiKeyInput] = useState('');
  const [clearTtsApiKey, setClearTtsApiKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!initialSettings) {
      setDraft(storeSettings);
    }
  }, [initialSettings, storeSettings]);

  useEffect(() => {
    if (initialRelayStations) {
      setRelayStations(initialRelayStations);
      return;
    }
    if (!autoLoad) return;
    let active = true;
    void api
      .listRelayStations()
      .then((res) => {
        if (active) setRelayStations(res.stations);
      })
      .catch(() => {
        /* Manual TTS URL/key fallback remains usable if relay listing fails. */
      });
    return () => {
      active = false;
    };
  }, [autoLoad, initialRelayStations]);

  const audioStations = relayStations.filter(
    (station) => !station.scopes || station.scopes.includes('audio'),
  );
  const linkedTtsAccountId = draft.ttsProviderAccountId ?? '';

  const handleSave = async () => {
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const res = await api.updateVoiceDuplexSettings({
        enabled: draft.enabled,
        autoSendEnabled: draft.autoSendEnabled,
        bargeInEnabled: draft.bargeInEnabled,
        vadSilenceMs: draft.vadSilenceMs,
        vadThreshold: draft.vadThreshold,
        maxTurnDurationSec: draft.maxTurnDurationSec,
        idleAutoStopSec: draft.idleAutoStopSec,
        maxSessionDurationMin: draft.maxSessionDurationMin,
        maxTurnsPerSession: draft.maxTurnsPerSession,
        ttsEnabled: draft.ttsEnabled,
        ttsBackend: draft.ttsBackend,
        ttsApiBaseUrl: draft.ttsApiBaseUrl,
        ttsAllowLoopbackEndpoint: draft.ttsAllowLoopbackEndpoint,
        ttsModel: draft.ttsModel,
        ttsVoice: draft.ttsVoice,
        ttsFormat: draft.ttsFormat,
        ttsSpeed: draft.ttsSpeed,
        ttsFallbackToBrowser: draft.ttsFallbackToBrowser,
        ttsProviderAccountId: draft.ttsProviderAccountId ?? null,
        ttsApiKey: !draft.ttsProviderAccountId && ttsApiKeyInput.trim()
          ? ttsApiKeyInput.trim()
          : undefined,
        clearTtsApiKey: !draft.ttsProviderAccountId && clearTtsApiKey ? true : undefined,
      });
      setDraft(res.settings);
      setVoiceDuplexSettingsStore(res.settings);
      setTtsApiKeyInput('');
      setClearTtsApiKey(false);
      setNotice(t('settings.voice.duplex.savedNotice'));
    } catch (cause) {
      setError(errorMessageOf(cause, t('settings.voice.duplex.error.save')));
    } finally {
      setSaving(false);
    }
  };

  const childrenDisabled = !draft.enabled || saving;

  return (
    <div className="voice-settings-card" data-settings-section="voice-duplex">
      <div className="settings-section-head">
        <AudioLines size={14} aria-hidden="true" />
        <h4 className="settings-section-title">{t('settings.voice.duplex.heading')}</h4>
      </div>

      <div className="settings-pref-row">
        <span className="settings-pref-label">{t('settings.voice.duplex.enableLabel')}</span>
        <button
          type="button"
          className={`toggle${draft.enabled ? ' is-on' : ''}`}
          aria-pressed={draft.enabled}
          aria-label={t('settings.voice.duplex.enableToggle')}
          data-voice-duplex-toggle="true"
          disabled={saving}
          onClick={() => setDraft((prev) => ({ ...prev, enabled: !prev.enabled }))}
        >
          <span className="toggle-knob" aria-hidden="true" />
        </button>
      </div>

      <p className="voice-settings-note" role="note" data-duplex-no-auto-approve="true">
        <ShieldCheck size={12} aria-hidden="true" /> {t('settings.voice.duplex.safetyNote')}
      </p>

      <div
        className={`voice-duplex-children${!draft.enabled ? ' is-disabled' : ''}`}
        aria-disabled={!draft.enabled || undefined}
      >
        <div className="settings-pref-row">
          <span className="settings-pref-label">{t('settings.voice.duplex.autoSendLabel')}</span>
          <button
            type="button"
            className={`toggle${draft.enabled && draft.autoSendEnabled ? ' is-on' : ''}`}
            aria-pressed={draft.autoSendEnabled}
            aria-label={t('settings.voice.duplex.autoSendToggle')}
            disabled={childrenDisabled}
            onClick={() => setDraft((prev) => ({ ...prev, autoSendEnabled: !prev.autoSendEnabled }))}
          >
            <span className="toggle-knob" aria-hidden="true" />
          </button>
        </div>

        <div className="settings-pref-row">
          <span className="settings-pref-label">{t('settings.voice.duplex.bargeInLabel')}</span>
          <button
            type="button"
            className={`toggle${draft.enabled && draft.bargeInEnabled ? ' is-on' : ''}`}
            aria-pressed={draft.bargeInEnabled}
            aria-label={t('settings.voice.duplex.bargeInToggle')}
            disabled={childrenDisabled}
            onClick={() => setDraft((prev) => ({ ...prev, bargeInEnabled: !prev.bargeInEnabled }))}
          >
            <span className="toggle-knob" aria-hidden="true" />
          </button>
        </div>

        <div className="voice-settings-grid">
          <label className="voice-settings-field">
            <span>{t('settings.voice.duplex.vadSilenceMs')}</span>
            <input
              type="number"
              min={300}
              max={5000}
              step={50}
              disabled={childrenDisabled}
              value={draft.vadSilenceMs}
              onChange={(e) => setDraft((prev) => ({ ...prev, vadSilenceMs: Number(e.target.value) }))}
            />
          </label>
          <label className="voice-settings-field">
            <span>{t('settings.voice.duplex.vadThreshold')}</span>
            <input
              type="number"
              min={0.01}
              max={0.5}
              step={0.005}
              disabled={childrenDisabled}
              value={draft.vadThreshold}
              onChange={(e) => setDraft((prev) => ({ ...prev, vadThreshold: Number(e.target.value) }))}
            />
          </label>
          <label className="voice-settings-field">
            <span>{t('settings.voice.duplex.maxTurnDurationSec')}</span>
            <input
              type="number"
              min={5}
              max={180}
              disabled={childrenDisabled}
              value={draft.maxTurnDurationSec}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, maxTurnDurationSec: Number(e.target.value) }))
              }
            />
          </label>
          <label className="voice-settings-field">
            <span>{t('settings.voice.duplex.idleAutoStopSec')}</span>
            <input
              type="number"
              min={15}
              max={600}
              disabled={childrenDisabled}
              value={draft.idleAutoStopSec}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, idleAutoStopSec: Number(e.target.value) }))
              }
            />
          </label>
          <label className="voice-settings-field">
            <span>{t('settings.voice.duplex.maxSessionDurationMin')}</span>
            <input
              type="number"
              min={1}
              max={60}
              disabled={childrenDisabled}
              value={draft.maxSessionDurationMin}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, maxSessionDurationMin: Number(e.target.value) }))
              }
            />
          </label>
          <label className="voice-settings-field">
            <span>{t('settings.voice.duplex.maxTurnsPerSession')}</span>
            <input
              type="number"
              min={1}
              max={100}
              disabled={childrenDisabled}
              value={draft.maxTurnsPerSession}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, maxTurnsPerSession: Number(e.target.value) }))
              }
            />
          </label>
        </div>
      </div>

      <div className="settings-pref-row">
        <span className="settings-pref-label">{t('settings.voice.duplex.ttsEnableLabel')}</span>
        <button
          type="button"
          className={`toggle${draft.ttsEnabled ? ' is-on' : ''}`}
          aria-pressed={draft.ttsEnabled}
          aria-label={t('settings.voice.duplex.ttsEnableToggle')}
          data-voice-tts-toggle="true"
          disabled={saving}
          onClick={() => setDraft((prev) => ({ ...prev, ttsEnabled: !prev.ttsEnabled }))}
        >
          <span className="toggle-knob" aria-hidden="true" />
        </button>
      </div>

      <div className="voice-settings-grid">
        <label className="voice-settings-field">
          <span>{t('settings.voice.duplex.ttsBackendLabel')}</span>
          <select
            aria-label={t('settings.voice.duplex.ttsBackendLabel')}
            value={draft.ttsBackend}
            onChange={(e) =>
              setDraft((prev) => ({ ...prev, ttsBackend: e.target.value as VoiceTtsBackend }))
            }
          >
            <option value="browser">{t('settings.voice.duplex.ttsBackendBrowser')}</option>
            <option value="openai-compatible">{t('settings.voice.duplex.ttsBackendApi')}</option>
          </select>
        </label>
        <label className="voice-settings-field">
          <span>{t('settings.voice.duplex.ttsSpeed')}</span>
          <input
            type="number"
            min={0.25}
            max={4.0}
            step={0.05}
            value={draft.ttsSpeed}
            onChange={(e) => setDraft((prev) => ({ ...prev, ttsSpeed: Number(e.target.value) }))}
          />
        </label>
      </div>

      {draft.ttsBackend === 'openai-compatible' ? (
        <>
          <label className="voice-settings-field">
            <span>{t('settings.voice.providerAccountLabel')}</span>
            <select
              aria-label={t('settings.voice.providerAccountLabel')}
              data-voice-tts-provider-account-select="true"
              value={linkedTtsAccountId}
              onChange={(e) => {
                const accountId = e.target.value;
                if (!accountId) {
                  setDraft((prev) => ({ ...prev, ttsProviderAccountId: null }));
                  return;
                }
                const station = audioStations.find((item) => item.id === accountId);
                setTtsApiKeyInput('');
                setClearTtsApiKey(false);
                setDraft((prev) => ({
                  ...prev,
                  ttsProviderAccountId: accountId,
                  ttsApiBaseUrl: station ? station.codexUrl : prev.ttsApiBaseUrl,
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
              <span>{t('settings.voice.duplex.ttsApiBaseUrl')}</span>
              <input
                type="url"
                value={draft.ttsApiBaseUrl}
                placeholder={t('settings.voice.duplex.ttsApiBaseUrlPlaceholder')}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, ttsApiBaseUrl: e.target.value }))
                }
              />
            </label>
            <label className="voice-settings-field">
              <span>{t('settings.voice.duplex.ttsModel')}</span>
              <input
                type="text"
                value={draft.ttsModel}
                placeholder={t('settings.voice.duplex.ttsModelPlaceholder')}
                onChange={(e) => setDraft((prev) => ({ ...prev, ttsModel: e.target.value }))}
              />
            </label>
            <label className="voice-settings-field">
              <span>{t('settings.voice.duplex.ttsVoice')}</span>
              <input
                type="text"
                value={draft.ttsVoice}
                placeholder={t('settings.voice.duplex.ttsVoicePlaceholder')}
                onChange={(e) => setDraft((prev) => ({ ...prev, ttsVoice: e.target.value }))}
              />
            </label>
            <label className="voice-settings-field">
              <span>{t('settings.voice.duplex.ttsFormat')}</span>
              <select
                value={draft.ttsFormat}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, ttsFormat: e.target.value as VoiceTtsFormat }))
                }
              >
                <option value="mp3">{t('settings.voice.duplex.format.mp3')}</option>
                <option value="opus">{t('settings.voice.duplex.format.opus')}</option>
                <option value="wav">{t('settings.voice.duplex.format.wav')}</option>
                <option value="aac">{t('settings.voice.duplex.format.aac')}</option>
                <option value="flac">{t('settings.voice.duplex.format.flac')}</option>
              </select>
            </label>
          </div>

          <label className="voice-settings-check">
            <input
              type="checkbox"
              checked={draft.ttsAllowLoopbackEndpoint}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, ttsAllowLoopbackEndpoint: e.target.checked }))
              }
            />
            <span>{t('settings.voice.duplex.ttsAllowLoopback')}</span>
          </label>

          {linkedTtsAccountId ? (
            <p className="voice-settings-note">
              {t('settings.voice.providerAccountLinkedNote')}
            </p>
          ) : (
            <label className="voice-settings-field">
              <span>{t('settings.voice.duplex.ttsApiKeyLabel')}</span>
              <div className="voice-settings-key-row">
                <input
                  type="password"
                  autoComplete="off"
                  value={ttsApiKeyInput}
                  placeholder={
                    draft.ttsApiKeyConfigured && !clearTtsApiKey
                      ? (draft.ttsApiKeyHint
                          ? t('settings.voice.duplex.ttsApiKeyConfigured', { hint: draft.ttsApiKeyHint })
                          : t('settings.voice.duplex.ttsApiKeyConfiguredNoHint'))
                      : t('settings.voice.duplex.ttsApiKeyEmpty')
                  }
                  onChange={(e) => {
                    setTtsApiKeyInput(e.target.value);
                    setClearTtsApiKey(false);
                  }}
                />
                {draft.ttsApiKeyConfigured && !clearTtsApiKey ? (
                  <button
                    type="button"
                    className="button button--ghost button--small"
                    onClick={() => {
                      setClearTtsApiKey(true);
                      setTtsApiKeyInput('');
                    }}
                  >
                    <Trash2 size={12} aria-hidden="true" />
                    <span>{t('settings.voice.clearApiKey')}</span>
                  </button>
                ) : null}
              </div>
            </label>
          )}

          <div className="settings-pref-row">
            <span className="settings-pref-label">{t('settings.voice.duplex.ttsFallbackLabel')}</span>
            <span className="settings-pref-state">
              {draft.ttsFallbackToBrowser ? t('settings.general.on') : t('settings.general.off')}
            </span>
            <button
              type="button"
              className={`toggle${draft.ttsFallbackToBrowser ? ' is-on' : ''}`}
              aria-pressed={draft.ttsFallbackToBrowser}
              aria-label={t('settings.voice.duplex.ttsFallbackToggle')}
              disabled={saving}
              onClick={() =>
                setDraft((prev) => ({
                  ...prev,
                  ttsFallbackToBrowser: !prev.ttsFallbackToBrowser,
                }))
              }
            >
              <span className="toggle-knob" aria-hidden="true" />
            </button>
          </div>
        </>
      ) : null}

      {error ? <div className="git-wt-error" role="alert">{error}</div> : null}
      {notice ? <div className="git-wt-notice" role="status">{notice}</div> : null}

      <div className="voice-settings-actions">
        <button
          type="button"
          className="button button--accent button--small"
          disabled={saving}
          data-voice-duplex-save-btn="true"
          onClick={() => void handleSave()}
        >
          {saving ? <Spinner size={12} /> : null}
          <span>{t('settings.voice.duplex.saveButton')}</span>
        </button>
      </div>
    </div>
  );
}
