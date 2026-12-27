import { useMemo, useState } from 'react';
import { CheckCircle2, Globe, Pencil, Plus, RefreshCw, RotateCcw, Trash2, Zap } from 'lucide-react';
import type {
  AgyRelayStatus,
  ClaudeAuthEnvField,
  CodexWireApi,
  CreateRelayStationInput,
  RelayStationSummary,
  RelayTargetId,
  UpdateRelayStationInput,
} from '../../lib/api/providerAccounts';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

function normalizeRootPreview(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return trimmed.replace(/\/v1$/i, '').replace(/\/+$/, '');
}

const TARGET_ORDER: RelayTargetId[] = ['codex', 'claude-code', 'agy'];

export interface RelayStationsSectionProps {
  stations: RelayStationSummary[];
  agyRelay: AgyRelayStatus;
  busy: boolean;
  testingStationId?: string | null;
  onCreate: (input: CreateRelayStationInput) => void;
  onUpdate: (id: string, input: UpdateRelayStationInput) => void;
  onDelete: (id: string) => void;
  onApply: (
    id: string,
    input: {
      targets: RelayTargetId[];
      syncModelGateway: boolean;
      syncRelayQuota: boolean;
    },
  ) => void;
  onDiscoverModels: (id: string) => void;
  onDisableAgyRelay: () => void;
}

export function RelayStationsSection({
  stations,
  agyRelay,
  busy,
  testingStationId = null,
  onCreate,
  onUpdate,
  onDelete,
  onApply,
  onDiscoverModels,
  onDisableAgyRelay,
}: RelayStationsSectionProps) {
  const { t } = useT();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [defaultModel, setDefaultModel] = useState('');
  const [wireApi, setWireApi] = useState<CodexWireApi>('responses');
  const [claudeAuthField, setClaudeAuthField] =
    useState<ClaudeAuthEnvField>('ANTHROPIC_AUTH_TOKEN');
  const [targets, setTargets] = useState<RelayTargetId[]>(['codex', 'claude-code', 'agy']);
  const [syncModelGateway, setSyncModelGateway] = useState(true);
  const [syncRelayQuota, setSyncRelayQuota] = useState(false);

  const rootPreview = useMemo(() => normalizeRootPreview(baseUrl), [baseUrl]);
  const allDiscoveredModels = useMemo(() => {
    const out = new Set<string>();
    for (const station of stations) {
      for (const model of station.discoveredModels) out.add(model);
    }
    return [...out].sort((a, b) => a.localeCompare(b));
  }, [stations]);

  const targetLabel = (id: RelayTargetId): string => {
    if (id === 'codex') return t('settings.accounts.relayTargetCodex');
    if (id === 'claude-code') return t('settings.accounts.relayTargetClaude');
    return t('settings.accounts.relayTargetAgy');
  };

  const toggleTarget = (id: RelayTargetId) => {
    setTargets((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  };

  const resetForm = () => {
    setEditingId(null);
    setName('');
    setBaseUrl('');
    setApiKey('');
    setDefaultModel('');
    setWireApi('responses');
    setClaudeAuthField('ANTHROPIC_AUTH_TOKEN');
    setTargets(['codex', 'claude-code', 'agy']);
  };

  const startEdit = (station: RelayStationSummary) => {
    setEditingId(station.id);
    setName(station.name);
    setBaseUrl(station.baseUrl);
    setApiKey('');
    setDefaultModel(station.defaultModel ?? '');
    setWireApi(station.wireApi);
    setClaudeAuthField(station.claudeAuthField);
    setTargets(station.targets.length > 0 ? station.targets : ['codex', 'claude-code', 'agy']);
  };

  const submitForm = () => {
    const trimmedUrl = baseUrl.trim();
    if (!trimmedUrl) return;
    if (editingId) {
      onUpdate(editingId, {
        name: name.trim() || undefined,
        baseUrl: trimmedUrl,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        defaultModel: defaultModel.trim() || null,
        wireApi,
        claudeAuthField,
        targets,
      });
      resetForm();
      return;
    }
    if (apiKey.trim().length < 8) return;
    onCreate({
      name: name.trim() || undefined,
      baseUrl: trimmedUrl,
      apiKey: apiKey.trim(),
      defaultModel: defaultModel.trim() || null,
      wireApi,
      claudeAuthField,
      targets,
    });
    resetForm();
  };

  const modelListId = 'relay-station-discovered-models';

  return (
    <section className="settings-section" data-testid="relay-stations-section">
      <div className="settings-section-head">
        <Globe size={14} aria-hidden="true" />
        <h3 className="settings-section-title">{t('settings.accounts.relayHeading')}</h3>
        <span className="settings-section-count">{stations.length}</span>
      </div>

      <p className="accounts-note">{t('settings.accounts.relayDesc')}</p>

      {agyRelay.enabled ? (
        <div className="accounts-drift-banner" role="status" data-testid="agy-relay-active-banner">
          <CheckCircle2 size={14} aria-hidden="true" />
          <span>
            <strong>
              {t('settings.accounts.relayAgyActiveTitle', {
                name: agyRelay.label ?? agyRelay.baseUrl ?? 'Relay',
              })}
            </strong>{' '}
            {t('settings.accounts.relayAgyActiveDesc', {
              url: agyRelay.baseUrl ?? '',
            })}
          </span>
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={busy}
            data-testid="agy-relay-disable-btn"
            onClick={onDisableAgyRelay}
          >
            <RotateCcw size={11} aria-hidden="true" />
            <span>{t('settings.accounts.relayAgyDisableBtn')}</span>
          </button>
        </div>
      ) : null}

      {stations.length === 0 ? (
        <p className="accounts-empty">{t('settings.accounts.relayEmpty')}</p>
      ) : (
        <div className="accounts-grid">
          {stations.map((station) => {
            const isTesting = testingStationId === station.id;
            const applyTargets =
              station.targets.length > 0 ? station.targets : targets;
            return (
              <article
                key={station.id}
                className={`account-card${station.appliedTargets.length > 0 ? ' is-active' : ''}`}
                data-relay-station-card={station.id}
              >
                <header className="account-card__head">
                  <div className="account-card__identity">
                    <strong className="account-card__email">{station.name}</strong>
                    <span className="account-card__sub">{station.maskedApiKey}</span>
                  </div>
                  <div className="account-card__badges">
                    {station.appliedTargets.map((target) => (
                      <span key={target} className="chip chip--ok">
                        <CheckCircle2 size={10} aria-hidden="true" />
                        <span>
                          {t('settings.accounts.relayAppliedBadge', {
                            target: targetLabel(target),
                          })}
                        </span>
                      </span>
                    ))}
                    {station.discoveredModels.length > 0 ? (
                      <span className="chip">
                        {t('settings.accounts.relayModelsCount', {
                          count: station.discoveredModels.length,
                        })}
                      </span>
                    ) : null}
                    {station.syncedModelGateway ? (
                      <span className="chip chip--ok">
                        {t('settings.accounts.relaySyncedGatewayBadge')}
                      </span>
                    ) : null}
                    {station.syncedRelayQuota ? (
                      <span className="chip chip--ok">
                        {t('settings.accounts.relaySyncedQuotaBadge')}
                      </span>
                    ) : null}
                  </div>
                </header>

                <div className="account-relay-meta">
                  <code className="account-relay-meta__url">
                    {t('settings.accounts.relayPreviewCodex', { url: station.codexUrl })}
                  </code>
                  <code className="account-relay-meta__url">
                    {t('settings.accounts.relayPreviewClaude', { url: station.claudeUrl })}
                  </code>
                  <code className="account-relay-meta__url">
                    {t('settings.accounts.relayPreviewAgy', { url: station.agyUrl })}
                  </code>
                  {station.defaultModel ? (
                    <span className="account-card__sub">{station.defaultModel}</span>
                  ) : null}
                </div>

                {station.lastTestOk === true ? (
                  <p className="accounts-note">
                    {t('settings.accounts.relayTestOk', {
                      count: station.discoveredModels.length,
                    })}
                  </p>
                ) : station.lastTestOk === false ? (
                  <p className="accounts-note">
                    {t('settings.accounts.relayTestFail', {
                      error: station.lastTestError ?? 'failed',
                    })}
                  </p>
                ) : null}

                <footer className="account-card__foot">
                  <div className="account-card__actions">
                    <button
                      type="button"
                      className="button button--small button--ghost"
                      disabled={busy || isTesting}
                      data-relay-test-btn={station.id}
                      onClick={() => onDiscoverModels(station.id)}
                    >
                      <RefreshCw size={11} aria-hidden="true" />
                      <span>
                        {isTesting
                          ? t('settings.accounts.relayTestingModels')
                          : t('settings.accounts.relayTestModelsBtn')}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="button button--small button--primary"
                      disabled={busy || applyTargets.length === 0}
                      data-relay-apply-btn={station.id}
                      onClick={() =>
                        onApply(station.id, {
                          targets: applyTargets,
                          syncModelGateway,
                          syncRelayQuota,
                        })
                      }
                    >
                      <Zap size={11} aria-hidden="true" />
                      <span>{t('settings.accounts.relayApplyBtn')}</span>
                    </button>
                  </div>
                  <div className="account-card__actions">
                    <button
                      type="button"
                      className="button button--small button--ghost"
                      disabled={busy}
                      aria-label={t('settings.accounts.relayEditBtn')}
                      onClick={() => startEdit(station)}
                    >
                      <Pencil size={11} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="button button--small button--ghost"
                      disabled={busy}
                      aria-label={t('settings.accounts.relayDeleteBtn')}
                      onClick={() => onDelete(station.id)}
                    >
                      <Trash2 size={11} aria-hidden="true" />
                    </button>
                  </div>
                </footer>
              </article>
            );
          })}
        </div>
      )}

      <div className="accounts-add-key-box" data-testid="relay-station-form">
        <div className="accounts-add-key-box__head">
          <span className="accounts-add-key-box__title">
            {editingId
              ? t('settings.accounts.relayFormEditTitle')
              : t('settings.accounts.relayFormAddTitle')}
          </span>
          {editingId ? (
            <button
              type="button"
              className="button button--small button--ghost"
              onClick={resetForm}
            >
              {t('settings.accounts.cancel')}
            </button>
          ) : null}
        </div>

        <div className="accounts-relay-grid">
          <input
            type="text"
            className="settings-text-input"
            value={name}
            placeholder={t('settings.accounts.relayNamePlaceholder')}
            aria-label={t('settings.accounts.relayNameLabel')}
            onChange={(e) => setName(e.target.value)}
          />
          <input
            type="url"
            className="settings-text-input"
            value={baseUrl}
            placeholder={t('settings.accounts.relayRootUrlPlaceholder')}
            aria-label={t('settings.accounts.relayRootUrlLabel')}
            onChange={(e) => setBaseUrl(e.target.value)}
          />
          <input
            type="password"
            className="settings-text-input"
            value={apiKey}
            placeholder={
              editingId
                ? t('settings.accounts.relayApiKeyEditPlaceholder')
                : t('settings.accounts.apiKeyPlaceholder')
            }
            aria-label={t('settings.accounts.relayApiKeyLabel')}
            onChange={(e) => setApiKey(e.target.value)}
          />
          <input
            type="text"
            className="settings-text-input"
            list={modelListId}
            value={defaultModel}
            placeholder={t('settings.accounts.relayDefaultModelPlaceholder')}
            aria-label={t('settings.accounts.relayDefaultModel')}
            onChange={(e) => setDefaultModel(e.target.value)}
          />
          <datalist id={modelListId}>
            {allDiscoveredModels.map((model) => (
              <option key={model} value={model} />
            ))}
          </datalist>
          <select
            className="settings-select"
            value={wireApi}
            aria-label={t('settings.accounts.relayWireApi')}
            onChange={(e) => setWireApi(e.target.value as CodexWireApi)}
          >
            <option value="responses">{t('settings.accounts.relayWireResponses')}</option>
            <option value="chat">{t('settings.accounts.relayWireChat')}</option>
          </select>
          <select
            className="settings-select"
            value={claudeAuthField}
            aria-label={t('settings.accounts.claudeAuthField')}
            onChange={(e) => setClaudeAuthField(e.target.value as ClaudeAuthEnvField)}
          >
            <option value="ANTHROPIC_AUTH_TOKEN">{t('settings.accounts.claudeAuthToken')}</option>
            <option value="ANTHROPIC_API_KEY">{t('settings.accounts.claudeApiKey')}</option>
          </select>
        </div>

        {rootPreview ? (
          <div className="account-relay-meta" data-testid="relay-url-preview">
            <code className="account-relay-meta__url">
              {t('settings.accounts.relayPreviewCodex', { url: `${rootPreview}/v1` })}
            </code>
            <code className="account-relay-meta__url">
              {t('settings.accounts.relayPreviewClaude', { url: rootPreview })}
            </code>
            <code className="account-relay-meta__url">
              {t('settings.accounts.relayPreviewAgy', { url: rootPreview })}
            </code>
          </div>
        ) : null}

        <div className="accounts-sync-checks">
          <span>{t('settings.accounts.relayTargetsLabel')}</span>
          {TARGET_ORDER.map((target) => (
            <label key={target} className="accounts-inline-check">
              <input
                type="checkbox"
                checked={targets.includes(target)}
                data-relay-target-check={target}
                onChange={() => toggleTarget(target)}
              />
              <span>{targetLabel(target)}</span>
            </label>
          ))}
          <label className="accounts-inline-check">
            <input
              type="checkbox"
              checked={syncModelGateway}
              onChange={(e) => setSyncModelGateway(e.target.checked)}
            />
            <span>{t('settings.accounts.relaySyncModelGateway')}</span>
          </label>
          <label className="accounts-inline-check">
            <input
              type="checkbox"
              checked={syncRelayQuota}
              onChange={(e) => setSyncRelayQuota(e.target.checked)}
            />
            <span>{t('settings.accounts.relaySyncRelayQuota')}</span>
          </label>
          <button
            type="button"
            className="button button--small button--primary"
            disabled={
              busy ||
              !baseUrl.trim() ||
              (!editingId && apiKey.trim().length < 8)
            }
            data-testid="relay-station-submit-btn"
            onClick={submitForm}
          >
            <Plus size={11} aria-hidden="true" />
            <span>
              {editingId
                ? t('settings.accounts.relayUpdateBtn')
                : t('settings.accounts.relayCreateBtn')}
            </span>
          </button>
        </div>
      </div>
    </section>
  );
}
