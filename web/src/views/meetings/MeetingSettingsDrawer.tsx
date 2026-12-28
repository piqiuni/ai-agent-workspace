import * as React from 'react';
import { useEffect, useState } from 'react';
import { Search, ShieldCheck, X } from 'lucide-react';
import { useT } from '../../i18n/store';
import { api, type RelayStationSummary } from '../../lib/api';
import './registerCatalogs';
import type {
  MeetingByoProbeResult,
  MeetingProviderId,
  MeetingsSettingsPublic,
  MeetingsSettingsUpdateInput,
} from '../../lib/api/meetings';

export interface MeetingSettingsDrawerProps {
  settings: MeetingsSettingsPublic;
  probeResult: MeetingByoProbeResult | null;
  busy: boolean;
  relayStations?: RelayStationSummary[];
  onSave: (input: MeetingsSettingsUpdateInput) => void | Promise<void>;
  onProbeLocal: (cliPath: string, modelPath: string) => void | Promise<void>;
  onClose: () => void;
}

export function MeetingSettingsDrawer({
  settings,
  probeResult,
  busy,
  relayStations: initialRelayStations,
  onSave,
  onProbeLocal,
  onClose,
}: MeetingSettingsDrawerProps) {
  const { t } = useT();
  const [activeProvider, setActiveProvider] = useState<MeetingProviderId>(settings.activeProvider);
  const [language, setLanguage] = useState(settings.language);
  const [baseUrl, setBaseUrl] = useState(settings.providers[settings.activeProvider].apiBaseUrl);
  const [model, setModel] = useState(settings.providers[settings.activeProvider].model);
  const [providerAccountId, setProviderAccountId] = useState<string>(
    settings.providers[settings.activeProvider].providerAccountId ?? '',
  );
  const [relayStations, setRelayStations] = useState<RelayStationSummary[]>(
    initialRelayStations ?? [],
  );
  const [apiKey, setApiKey] = useState('');
  const [localCliPath, setLocalCliPath] = useState(settings.localCliPath);
  const [localModelPath, setLocalModelPath] = useState(settings.localModelPath);

  useEffect(() => {
    setBaseUrl(settings.providers[activeProvider].apiBaseUrl);
    setModel(settings.providers[activeProvider].model);
    setProviderAccountId(settings.providers[activeProvider].providerAccountId ?? '');
    setApiKey('');
  }, [activeProvider, settings]);

  useEffect(() => {
    if (initialRelayStations) {
      setRelayStations(initialRelayStations);
      return;
    }
    if (typeof window === 'undefined') return;
    let active = true;
    void api
      .listRelayStations()
      .then((res) => {
        if (active) setRelayStations(res.stations);
      })
      .catch(() => {
        /* Manual meeting provider URL/key fallback remains usable. */
      });
    return () => {
      active = false;
    };
  }, [initialRelayStations]);

  const audioStations = relayStations.filter(
    (station) => !station.scopes || station.scopes.includes('audio'),
  );
  const providerCfg = settings.providers[activeProvider];

  return (
    <section
      className="meetings-settings-drawer"
      aria-label={t('meetings.settingsTitle')}
      data-meeting-settings="true"
    >
      <div className="meetings-card-head">
        <strong>{t('meetings.settingsTitle')}</strong>
        <button type="button" className="meetings-btn" onClick={onClose}>
          <X size={14} aria-hidden="true" />
          {t('meetings.settingsClose')}
        </button>
      </div>

      <div className="meetings-settings-grid">
        <label className="meetings-field">
          <span>{t('meetings.settingsProvider')}</span>
          <select
            className="meetings-input"
            value={activeProvider}
            onChange={(event) => setActiveProvider(event.target.value as MeetingProviderId)}
          >
            <option value="deepgram">{t('meetings.provider.deepgram')}</option>
            <option value="openai-diarize">{t('meetings.provider.openaiDiarize')}</option>
            <option value="gemini-audio">{t('meetings.provider.geminiAudio')}</option>
            <option value="local-cli">{t('meetings.provider.localCli')}</option>
          </select>
        </label>

        <label className="meetings-field">
          <span>{t('meetings.settingsLanguage')}</span>
          <input
            type="text"
            className="meetings-input"
            value={language}
            onChange={(event) => setLanguage(event.target.value)}
          />
        </label>

        {activeProvider !== 'local-cli' && (
          <>
            <label className="meetings-field">
              <span>{t('meetings.settingsProviderAccount')}</span>
              <select
                className="meetings-input"
                data-meeting-provider-account-select="true"
                value={providerAccountId}
                onChange={(event) => {
                  const nextId = event.target.value;
                  setProviderAccountId(nextId);
                  setApiKey('');
                  if (nextId) {
                    const station = audioStations.find((item) => item.id === nextId);
                    if (station) setBaseUrl(station.codexUrl);
                  }
                }}
              >
                <option value="">{t('meetings.settingsProviderAccountManual')}</option>
                {audioStations.map((station) => (
                  <option key={station.id} value={station.id}>
                    {station.name} ({station.maskedApiKey})
                  </option>
                ))}
              </select>
            </label>
            <label className="meetings-field">
              <span>{t('meetings.settingsBaseUrl')}</span>
              <input
                type="url"
                className="meetings-input"
                value={baseUrl}
                onChange={(event) => setBaseUrl(event.target.value)}
              />
            </label>
            <label className="meetings-field">
              <span>{t('meetings.settingsModel')}</span>
              <input
                type="text"
                className="meetings-input"
                value={model}
                onChange={(event) => setModel(event.target.value)}
              />
            </label>
            {providerAccountId ? (
              <span className="meetings-muted">{t('meetings.settingsProviderAccountNote')}</span>
            ) : (
              <label className="meetings-field">
                <span>{t('meetings.settingsApiKey')}</span>
                <input
                  type="password"
                  className="meetings-input"
                  autoComplete="off"
                  placeholder={
                    providerCfg.apiKeyConfigured && providerCfg.apiKeyHint
                      ? t('meetings.settingsApiKeyHint', { hint: providerCfg.apiKeyHint })
                      : t('meetings.settingsApiKeyEmpty')
                  }
                  value={apiKey}
                  onChange={(event) => setApiKey(event.target.value)}
                />
              </label>
            )}
          </>
        )}

        <label className="meetings-field">
          <span>{t('meetings.settingsLocalCliPath')}</span>
          <input
            type="text"
            className="meetings-input"
            value={localCliPath}
            onChange={(event) => setLocalCliPath(event.target.value)}
          />
        </label>
        <label className="meetings-field">
          <span>{t('meetings.settingsLocalModelPath')}</span>
          <input
            type="text"
            className="meetings-input"
            value={localModelPath}
            onChange={(event) => setLocalModelPath(event.target.value)}
          />
        </label>
      </div>

      <div className="meetings-controls-row">
        <button
          type="button"
          className="meetings-btn meetings-btn--primary"
          disabled={busy}
          onClick={() => {
            void onSave({
              activeProvider,
              language,
              localCliPath,
              localModelPath,
              providers:
                activeProvider === 'local-cli'
                  ? undefined
                  : {
                      [activeProvider]: {
                        apiBaseUrl: baseUrl,
                        model,
                        providerAccountId: providerAccountId || null,
                        ...(!providerAccountId && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
                      },
                    },
            });
            setApiKey('');
          }}
        >
          {busy ? t('meetings.settingsSaving') : t('meetings.settingsSave')}
        </button>

        {activeProvider !== 'local-cli' && !providerCfg.providerAccountId && providerCfg.apiKeyConfigured && (
          <button
            type="button"
            className="meetings-btn"
            disabled={busy}
            onClick={() => {
              void onSave({
                providers: { [activeProvider]: { clearApiKey: true } },
              });
            }}
          >
            {t('meetings.settingsClearKey')}
          </button>
        )}

        <button
          type="button"
          className="meetings-btn"
          disabled={busy}
          onClick={() => {
            void onProbeLocal(localCliPath, localModelPath);
          }}
        >
          <Search size={14} aria-hidden="true" />
          {t('meetings.settingsProbeBtn')}
        </button>
      </div>

      <div className="meetings-controls-row meetings-muted">
        <ShieldCheck size={14} aria-hidden="true" />
        <span>{t('meetings.settingsSecurityNote')}</span>
        <span>·</span>
        <span>{t('meetings.settingsAutoDownloadOff')}</span>
      </div>

      {probeResult && (
        <span className="meetings-muted" data-meeting-probe-result="true">
          {probeResult.detectedCliPath
            ? t('meetings.settingsProbeDetected', { path: probeResult.detectedCliPath })
            : t('meetings.settingsProbeNone')}
        </span>
      )}
    </section>
  );
}
