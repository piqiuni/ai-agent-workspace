import { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Globe,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Terminal,
  Trash2,
  Zap,
} from 'lucide-react';
import type {
  AgyRelayStatus,
  ClaudeAuthEnvField,
  CliWritebackBackupMeta,
  CliWritebackPreviewResponse,
  CodexWireApi,
  CreateRelayStationInput,
  LocalCliCandidateDto,
  NewApiOverviewResponse,
  NewApiPricingResponse,
  NewApiTokensResponse,
  RelayScopeId,
  RelayStationAdapter,
  RelayStationKind,
  RelayStationSummary,
  RelayTargetId,
  UpdateRelayStationInput,
} from '../../lib/api/providerAccounts';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';
import '../../i18n/providerDiscoveryCatalogs';
import { CliWritebackDrawer } from './CliWritebackDrawer';
import { LocalCliDiscoveryCard } from './LocalCliDiscoveryCard';
import { NewApiStationPanel } from './NewApiStationPanel';

function normalizeRootPreview(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return trimmed.replace(/\/v1$/i, '').replace(/\/+$/, '');
}

const TARGET_ORDER: RelayTargetId[] = ['codex', 'claude-code', 'agy'];
const SCOPE_ORDER: RelayScopeId[] = ['cli', 'chat', 'image', 'audio', 'usage-read'];
const DEFAULT_SCOPES: RelayScopeId[] = [...SCOPE_ORDER];

export interface RelayStationsSectionProps {
  stations: RelayStationSummary[];
  agyRelay: AgyRelayStatus;
  busy: boolean;
  testingStationId?: string | null;
  discoveryCandidates?: LocalCliCandidateDto[] | null;
  discoveryScanning?: boolean;
  discoveryErrorCode?: string | null;
  discoveryErrorMessage?: string | null;
  onScanLocalCli?: () => void;
  onImportLocalCli?: (candidateId: string) => void;
  onResyncLocalCli?: (stationId: string) => void;
  onCreate: (input: CreateRelayStationInput) => void;
  onUpdate: (id: string, input: UpdateRelayStationInput) => void;
  onDelete: (id: string) => void;
  onApply: (
    id: string,
    input: { targets: RelayTargetId[]; syncModelGateway: boolean; syncRelayQuota: boolean },
  ) => void;
  onDiscoverModels: (id: string) => void;
  onDisableAgyRelay: () => void;
  newApiState?: Record<string, { overview?: NewApiOverviewResponse | null; pricing?: NewApiPricingResponse | null; tokens?: NewApiTokensResponse | null; loading?: boolean }>;
  onSaveManagement?: (id: string, input: { managementUserId?: string; managementToken?: string; clear?: boolean }) => void;
  onRefreshNewApi?: (id: string) => void;
  onLoadNewApiPricing?: (id: string) => void;
  onBindNewApiToken?: (id: string, tokenId: string, mode: 'update' | 'create_sibling', openWritebackAfter?: boolean) => void;
  writebackStationId?: string | null;
  writebackPreview?: CliWritebackPreviewResponse | null;
  writebackBackups?: CliWritebackBackupMeta[];
  writebackErrorCode?: string | null;
  writebackErrorMessage?: string | null;
  onOpenWriteback?: (id: string) => void;
  onCloseWriteback?: () => void;
  onPreviewWriteback?: (id: string, targets: RelayTargetId[]) => void;
  onApplyWriteback?: (input: { stationId: string; targets: RelayTargetId[]; expectedDigests: Record<string, string>; confirmed: boolean }) => void;
  onRefreshWritebackBackups?: () => void;
  onRollbackWriteback?: (input: { backupId: string; confirmed: boolean }) => void;
}

export function RelayStationsSection({
  stations,
  agyRelay,
  busy,
  testingStationId = null,
  discoveryCandidates = null,
  discoveryScanning = false,
  discoveryErrorCode = null,
  discoveryErrorMessage = null,
  onScanLocalCli = () => {},
  onImportLocalCli = () => {},
  onResyncLocalCli = () => {},
  onCreate,
  onUpdate,
  onDelete,
  onApply,
  onDiscoverModels,
  onDisableAgyRelay,
  newApiState = {},
  onSaveManagement = () => {},
  onRefreshNewApi = () => {},
  onLoadNewApiPricing = () => {},
  onBindNewApiToken = () => {},
  writebackStationId = null,
  writebackPreview = null,
  writebackBackups = [],
  writebackErrorCode = null,
  writebackErrorMessage = null,
  onOpenWriteback = () => {},
  onCloseWriteback = () => {},
  onPreviewWriteback = () => {},
  onApplyWriteback = () => {},
  onRefreshWritebackBackups = () => {},
  onRollbackWriteback = () => {},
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
  const [kind, setKind] = useState<RelayStationKind>('relay');
  const [adapter, setAdapter] = useState<RelayStationAdapter>('generic');
  const [scopes, setScopes] = useState<RelayScopeId[]>(DEFAULT_SCOPES);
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

  const targetLabel = (id: RelayTargetId): string =>
    id === 'codex'
      ? t('settings.accounts.relayTargetCodex')
      : id === 'claude-code'
        ? t('settings.accounts.relayTargetClaude')
        : t('settings.accounts.relayTargetAgy');

  const kindLabel = (value: RelayStationKind | undefined): string =>
    value === 'official'
      ? t('settings.accounts.meta.kindOfficial')
      : value === 'local'
        ? t('settings.accounts.meta.kindLocal')
        : t('settings.accounts.meta.kindRelay');

  const adapterLabel = (value: RelayStationAdapter | undefined): string =>
    value === 'newapi'
      ? t('settings.accounts.meta.adapterNewapi')
      : value === 'sub2api'
        ? t('settings.accounts.meta.adapterSub2api')
        : value === 'litellm'
          ? t('settings.accounts.meta.adapterLitellm')
          : t('settings.accounts.meta.adapterGeneric');

  const scopeLabel = (value: RelayScopeId): string =>
    value === 'cli'
      ? t('settings.accounts.meta.scopeCli')
      : value === 'chat'
        ? t('settings.accounts.meta.scopeChat')
        : value === 'image'
          ? t('settings.accounts.meta.scopeImage')
          : value === 'audio'
            ? t('settings.accounts.meta.scopeAudio')
            : t('settings.accounts.meta.scopeUsageRead');

  const toggleTarget = (id: RelayTargetId) => {
    setTargets((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  };

  const toggleScope = (id: RelayScopeId) => {
    setScopes((current) =>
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
    setKind('relay');
    setAdapter('generic');
    setScopes(DEFAULT_SCOPES);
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
    setKind(station.kind ?? 'relay');
    setAdapter(station.adapter ?? 'generic');
    setScopes(station.scopes && station.scopes.length > 0 ? station.scopes : DEFAULT_SCOPES);
    setTargets(station.targets.length > 0 ? station.targets : ['codex', 'claude-code', 'agy']);
  };

  const submitForm = () => {
    const trimmedUrl = baseUrl.trim();
    if (!trimmedUrl) return;
    const chosenScopes = scopes.length > 0 ? scopes : DEFAULT_SCOPES;
    if (editingId) {
      onUpdate(editingId, {
        name: name.trim() || undefined,
        baseUrl: trimmedUrl,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        defaultModel: defaultModel.trim() || null,
        wireApi,
        claudeAuthField,
        kind,
        adapter,
        scopes: chosenScopes,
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
      kind,
      adapter,
      scopes: chosenScopes,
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

      <LocalCliDiscoveryCard
        candidates={discoveryCandidates}
        scanning={discoveryScanning}
        busy={busy}
        errorCode={discoveryErrorCode}
        errorMessage={discoveryErrorMessage}
        onScan={onScanLocalCli}
        onImport={onImportLocalCli}
        onResync={onResyncLocalCli}
      />

      {agyRelay.enabled ? (
        <div className="accounts-drift-banner" role="status" data-testid="agy-relay-active-banner">
          <CheckCircle2 size={14} aria-hidden="true" />
          <span>
            <strong>
              {t('settings.accounts.relayAgyActiveTitle', {
                name: agyRelay.label ?? agyRelay.baseUrl ?? 'Relay',
              })}
            </strong>{' '}
            {t('settings.accounts.relayAgyActiveDesc', { url: agyRelay.baseUrl ?? '' })}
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
            const applyTargets = station.targets.length > 0 ? station.targets : targets;
            const stationScopes = station.scopes ?? [];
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
                    <span className="chip" data-relay-kind-badge={station.kind ?? 'relay'}>
                      {kindLabel(station.kind)}
                    </span>
                    <span className="chip" data-relay-adapter-badge={station.adapter ?? 'generic'}>
                      {adapterLabel(station.adapter)}
                    </span>
                    <span
                      className={`chip${station.encryptedAtRest === false ? ' chip--warn' : ' chip--ok'}`}
                      data-relay-encrypted-badge={station.encryptedAtRest === false ? 'false' : 'true'}
                    >
                      <ShieldCheck size={10} aria-hidden="true" />
                      <span>
                        {station.encryptedAtRest === false
                          ? t('settings.accounts.meta.plaintextBadge')
                          : t('settings.accounts.meta.encryptedBadge')}
                      </span>
                    </span>
                    {station.importSource ? (
                      <span className="chip" data-relay-import-source={station.importSource.originLabel}>
                        {t('settings.accounts.meta.importSourceBadge', {
                          origin: station.importSource.originLabel,
                        })}
                      </span>
                    ) : null}
                    {station.appliedTargets.map((target) => (
                      <span key={target} className="chip chip--ok">
                        <CheckCircle2 size={10} aria-hidden="true" />
                        <span>
                          {t('settings.accounts.relayAppliedBadge', { target: targetLabel(target) })}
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

                {stationScopes.length > 0 ? (
                  <div className="account-relay-scopes" data-relay-scopes={station.id}>
                    {stationScopes.map((scope) => (
                      <span key={scope} className="chip">
                        {scopeLabel(scope)}
                      </span>
                    ))}
                    {station.credentialRevision ? (
                      <span className="account-card__sub">
                        {t('settings.accounts.meta.revisionBadge', {
                          rev: station.credentialRevision,
                        })}
                      </span>
                    ) : null}
                  </div>
                ) : null}

                {station.lastTestOk === true ? (
                  <p className="accounts-note">
                    {t('settings.accounts.relayTestOk', { count: station.discoveredModels.length })}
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
                    {station.importSource ? (
                      <button
                        type="button"
                        className="button button--small button--ghost"
                        disabled={busy}
                        data-relay-resync-btn={station.id}
                        onClick={() => onResyncLocalCli(station.id)}
                      >
                        <RefreshCw size={11} aria-hidden="true" />
                        <span>{t('settings.accounts.discovery.resyncBtn')}</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="button button--small button--ghost"
                      disabled={busy}
                      data-relay-writeback-btn={station.id}
                      onClick={() => onOpenWriteback(station.id)}
                    >
                      <Terminal size={11} aria-hidden="true" />
                      <span>{t('settings.accounts.writeback.openBtn')}</span>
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
                {(station.adapter === 'newapi' || station.managementConfigured) ? (
                  <NewApiStationPanel
                    station={station}
                    busy={busy}
                    overview={newApiState[station.id]?.overview ?? null}
                    pricing={newApiState[station.id]?.pricing ?? null}
                    tokens={newApiState[station.id]?.tokens ?? null}
                    loading={Boolean(newApiState[station.id]?.loading)}
                    onSaveManagement={onSaveManagement}
                    onRefresh={onRefreshNewApi}
                    onLoadPricing={onLoadNewApiPricing}
                    onBindToken={onBindNewApiToken}
                  />
                ) : null}
              </article>
            );
          })}
        </div>
      )}

      {writebackStationId && stations.some((s) => s.id === writebackStationId) ? (
        <CliWritebackDrawer
          station={stations.find((s) => s.id === writebackStationId)!}
          busy={busy}
          preview={writebackPreview?.stationId === writebackStationId ? writebackPreview : null}
          backups={writebackBackups}
          errorCode={writebackErrorCode}
          errorMessage={writebackErrorMessage}
          onClose={onCloseWriteback}
          onPreview={onPreviewWriteback}
          onApply={onApplyWriteback}
          onRefreshBackups={onRefreshWritebackBackups}
          onRollback={onRollbackWriteback}
        />
      ) : null}

      <div className="accounts-add-key-box" data-testid="relay-station-form">
        <div className="accounts-add-key-box__head">
          <span className="accounts-add-key-box__title">
            {editingId
              ? t('settings.accounts.relayFormEditTitle')
              : t('settings.accounts.relayFormAddTitle')}
          </span>
          {editingId ? (
            <button type="button" className="button button--small button--ghost" onClick={resetForm}>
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
            value={kind}
            aria-label={t('settings.accounts.meta.kindLabel')}
            data-testid="relay-kind-select"
            onChange={(e) => setKind(e.target.value as RelayStationKind)}
          >
            <option value="relay">{t('settings.accounts.meta.kindRelay')}</option>
            <option value="official">{t('settings.accounts.meta.kindOfficial')}</option>
            <option value="local">{t('settings.accounts.meta.kindLocal')}</option>
          </select>
          <select
            className="settings-select"
            value={adapter}
            aria-label={t('settings.accounts.meta.adapterLabel')}
            data-testid="relay-adapter-select"
            onChange={(e) => setAdapter(e.target.value as RelayStationAdapter)}
          >
            <option value="generic">{t('settings.accounts.meta.adapterGeneric')}</option>
            <option value="newapi">{t('settings.accounts.meta.adapterNewapi')}</option>
            <option value="sub2api">{t('settings.accounts.meta.adapterSub2api')}</option>
            <option value="litellm">{t('settings.accounts.meta.adapterLitellm')}</option>
          </select>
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

        <div className="accounts-sync-checks" data-testid="relay-scopes-checks">
          <span>{t('settings.accounts.meta.scopesLabel')}</span>
          {SCOPE_ORDER.map((scope) => (
            <label key={scope} className="accounts-inline-check">
              <input
                type="checkbox"
                checked={scopes.includes(scope)}
                data-relay-scope-check={scope}
                onChange={() => toggleScope(scope)}
              />
              <span>{scopeLabel(scope)}</span>
            </label>
          ))}
        </div>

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
            disabled={busy || !baseUrl.trim() || (!editingId && apiKey.trim().length < 8)}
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
