import { useCallback, useEffect, useState } from 'react';
import {
  api,
  ApiError,
  type AgyAccountSummary,
  type CodexAccountSummary,
  type LocalCliCandidateDto,
  type ProviderAccountsSnapshot,
} from '../../lib/api';
import type {
  CliWritebackBackupMeta,
  CliWritebackPreviewResponse,
  NewApiOverviewResponse,
  NewApiPricingResponse,
  NewApiTokensResponse,
} from '../../lib/api/providerAccounts';
import { FieldError, Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';
import '../../i18n/providerDiscoveryCatalogs';
import { AgyAccountsSection } from './AgyAccountsSection';
import { CodexAccountsSection } from './CodexAccountsSection';
import { ClaudeAccountsSection } from './ClaudeAccountsSection';
import { AutoSwitchPolicyCard } from './AutoSwitchPolicyCard';
import { RelayStationsSection } from './RelayStationsSection';

export type ProviderAccountsTab = 'all' | 'relays' | 'agy' | 'codex' | 'claude';

function errorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function ProviderAccountsPanel({
  initialSnapshot = null,
  initialTab = 'all',
}: {
  initialSnapshot?: ProviderAccountsSnapshot | null;
  initialTab?: ProviderAccountsTab;
}) {
  const { t } = useT();
  const [snapshot, setSnapshot] = useState<ProviderAccountsSnapshot | null>(initialSnapshot);
  const [activeTab, setActiveTab] = useState<ProviderAccountsTab>(initialTab);
  const [loading, setLoading] = useState(initialSnapshot === null);
  const [busy, setBusy] = useState(false);
  const [testingStationId, setTestingStationId] = useState<string | null>(null);
  const [discoveryCandidates, setDiscoveryCandidates] = useState<LocalCliCandidateDto[] | null>(null);
  const [discoveryScanning, setDiscoveryScanning] = useState(false);
  const [discoveryErrorCode, setDiscoveryErrorCode] = useState<string | null>(null);
  const [discoveryErrorMessage, setDiscoveryErrorMessage] = useState<string | null>(null);
  const [newApiState, setNewApiState] = useState<Record<string, { overview?: NewApiOverviewResponse | null; pricing?: NewApiPricingResponse | null; tokens?: NewApiTokensResponse | null; loading?: boolean }>>({});
  const [writebackStationId, setWritebackStationId] = useState<string | null>(null);
  const [writebackPreview, setWritebackPreview] = useState<CliWritebackPreviewResponse | null>(null);
  const [writebackBackups, setWritebackBackups] = useState<CliWritebackBackupMeta[]>([]);
  const [writebackErrorCode, setWritebackErrorCode] = useState<string | null>(null);
  const [writebackErrorMessage, setWritebackErrorMessage] = useState<string | null>(null);
  const [restartRunning, setRestartRunning] = useState(true);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');

  const loadSnapshot = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setSnapshot(await api.providerAccounts());
    } catch (cause) {
      setError(errorMessage(cause, t('settings.accounts.agyEmpty')));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (initialSnapshot === null) {
      void loadSnapshot();
    }
  }, [initialSnapshot, loadSnapshot]);

  const refreshDiscovery = async () => {
    setDiscoveryScanning(true);
    setDiscoveryErrorCode(null);
    setDiscoveryErrorMessage(null);
    try {
      const res = await api.discoverLocalCliProviders();
      setDiscoveryCandidates(res.candidates);
    } catch (cause) {
      const code = cause instanceof ApiError ? cause.code ?? null : null;
      setDiscoveryErrorCode(code);
      setDiscoveryErrorMessage(errorMessage(cause, 'Scan failed'));
    } finally {
      setDiscoveryScanning(false);
    }
  };

  const refreshWritebackBackups = async () => {
    setWritebackErrorCode(null);
    setWritebackErrorMessage(null);
    try {
      const res = await api.listCliWritebackBackups();
      setWritebackBackups(res.backups);
    } catch (cause) {
      setWritebackErrorCode(cause instanceof ApiError ? cause.code ?? null : null);
      setWritebackErrorMessage(errorMessage(cause, 'Failed to load backups'));
    }
  };

  const refreshNewApi = async (stationId: string) => {
    setNewApiState((prev) => ({ ...prev, [stationId]: { ...prev[stationId], loading: true } }));
    try {
      const [overview, tokens] = await Promise.all([
        api.getNewApiOverview(stationId),
        api.listNewApiTokens(stationId).catch((cause: unknown) =>
          cause instanceof ApiError && String(cause.code) === 'management_credential_required' ? null : Promise.reject(cause),
        ),
      ]);
      setNewApiState((prev) => ({ ...prev, [stationId]: { ...prev[stationId], overview, tokens, loading: false } }));
    } catch (cause) {
      setNewApiState((prev) => ({ ...prev, [stationId]: { ...prev[stationId], loading: false } }));
      setError(errorMessage(cause, 'NewAPI refresh failed'));
    }
  };

  const runAction = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      await fn();
    } catch (cause) {
      setError(errorMessage(cause, 'Operation failed'));
    } finally {
      setBusy(false);
    }
  };

  if (loading && !snapshot) {
    return (
      <div className="settings-loading">
        <Spinner size={14} />
      </div>
    );
  }

  if (!snapshot) {
    return <FieldError>{error}</FieldError>;
  }

  const tabs: Array<{ id: ProviderAccountsTab; label: string }> = [
    { id: 'all', label: t('settings.accounts.tabAll') },
    { id: 'relays', label: t('settings.accounts.tabRelays') },
    { id: 'agy', label: t('settings.accounts.tabAgy') },
    { id: 'codex', label: t('settings.accounts.tabCodex') },
    { id: 'claude', label: t('settings.accounts.tabClaude') },
  ];

  const showRelays = activeTab === 'relays' || activeTab === 'all';
  const showAgy = activeTab === 'agy' || activeTab === 'all';
  const showCodex = activeTab === 'codex' || activeTab === 'all';
  const showClaude = activeTab === 'claude' || activeTab === 'all';

  const summaryItems: Array<{ id: Exclude<ProviderAccountsTab, 'all'>; label: string; count: number }> = [
    { id: 'relays', label: t('settings.accounts.overviewRelays'), count: snapshot.relays?.length ?? 0 },
    { id: 'agy', label: t('settings.accounts.overviewAgy'), count: snapshot.agy.accounts.length },
    { id: 'codex', label: t('settings.accounts.overviewCodex'), count: snapshot.codex.accounts.length },
    { id: 'claude', label: t('settings.accounts.overviewClaude'), count: snapshot.claude?.accounts.length ?? 0 },
  ];

  return (
    <div
      className="provider-accounts-panel"
      data-settings-section="provider-accounts"
      data-testid="provider-accounts-panel"
    >
      <div className="provider-accounts-overview" data-testid="provider-accounts-overview">
        {summaryItems.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`provider-accounts-stat${activeTab === item.id ? ' is-active' : ''}`}
            onClick={() => setActiveTab(activeTab === item.id ? 'all' : item.id)}
          >
            <span className="provider-accounts-stat__label">{item.label}</span>
            <strong className="provider-accounts-stat__value">{item.count}</strong>
          </button>
        ))}
      </div>
      <p className="settings-note provider-accounts-hint">{t('settings.accounts.overviewHint')}</p>

      <div className="segmented provider-accounts-tabs" role="tablist" data-testid="provider-accounts-tabs">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            data-accounts-tab={tab.id}
            className={`segment${activeTab === tab.id ? ' segment--active' : ''}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {feedback ? (
        <div className="provider-auth-feedback" role="status">
          {feedback}
        </div>
      ) : null}
      <FieldError>{error}</FieldError>

      <div className={`provider-accounts-sections${activeTab === 'all' ? ' is-split' : ''}`}>

      {showRelays ? (
        <RelayStationsSection
          stations={snapshot.relays ?? []}
          agyRelay={
            snapshot.agyRelay ?? {
              enabled: false,
              stationId: null,
              label: null,
              baseUrl: null,
              defaultModel: null,
              maskedApiKey: null,
              updatedAt: null,
            }
          }
          busy={busy}
          testingStationId={testingStationId}
          discoveryCandidates={discoveryCandidates}
          discoveryScanning={discoveryScanning}
          discoveryErrorCode={discoveryErrorCode}
          discoveryErrorMessage={discoveryErrorMessage}
          onScanLocalCli={() => void refreshDiscovery()}
          onImportLocalCli={(candidateId) =>
            void runAction(async () => {
              const res = await api.importLocalCliProvider(candidateId);
              setSnapshot((prev) =>
                prev ? { ...prev, relays: res.stations, agyRelay: res.agyRelay } : prev,
              );
              setFeedback(
                t('settings.accounts.discovery.importedFeedback', { name: res.station.name }),
              );
              await refreshDiscovery();
            })
          }
          onResyncLocalCli={(stationId) =>
            void runAction(async () => {
              const res = await api.resyncLocalCliProvider(stationId);
              setSnapshot((prev) =>
                prev ? { ...prev, relays: res.stations, agyRelay: res.agyRelay } : prev,
              );
              setFeedback(
                t('settings.accounts.discovery.resyncedFeedback', { name: res.station.name }),
              );
              await refreshDiscovery();
            })
          }
          onCreate={(input) =>
            void runAction(async () => {
              const res = await api.createRelayStation(input);
              setSnapshot((prev) =>
                prev ? { ...prev, relays: res.stations, agyRelay: res.agyRelay } : prev,
              );
              setFeedback(
                t('settings.accounts.relayCreated', { name: res.station.name }),
              );
            })
          }
          onUpdate={(id, input) =>
            void runAction(async () => {
              const res = await api.updateRelayStation(id, input);
              setSnapshot((prev) =>
                prev ? { ...prev, relays: res.stations, agyRelay: res.agyRelay } : prev,
              );
              setFeedback(
                t('settings.accounts.relayUpdated', { name: res.station.name }),
              );
            })
          }
          onDelete={(id) =>
            void runAction(async () => {
              const res = await api.deleteRelayStation(id);
              setSnapshot((prev) =>
                prev ? { ...prev, relays: res.stations, agyRelay: res.agyRelay } : prev,
              );
              setFeedback(t('settings.accounts.relayDeleted'));
            })
          }
          onApply={(id, input) =>
            void runAction(async () => {
              const res = await api.applyRelayStation(id, input);
              setSnapshot(res.snapshot);
              setFeedback(
                res.warnings.length > 0
                  ? t('settings.accounts.feedbackRelaySyncWarn', {
                      detail: res.warnings.join('; '),
                    })
                  : t('settings.accounts.relayApplied', {
                      targets: res.appliedTargets.join(', '),
                    }),
              );
            })
          }
          onDiscoverModels={(id) =>
            void runAction(async () => {
              setTestingStationId(id);
              try {
                const res = await api.discoverRelayModels(id);
                setSnapshot((prev) =>
                  prev ? { ...prev, relays: res.stations, agyRelay: res.agyRelay } : prev,
                );
                setFeedback(
                  res.ok
                    ? t('settings.accounts.relayTestOk', { count: res.models.length })
                    : t('settings.accounts.relayTestFail', { error: res.error ?? 'failed' }),
                );
              } finally {
                setTestingStationId(null);
              }
            })
          }
          onDisableAgyRelay={() =>
            void runAction(async () => {
              const res = await api.disableAgyRelay();
              setSnapshot((prev) =>
                prev ? { ...prev, relays: res.stations, agyRelay: res.agyRelay } : prev,
              );
              setFeedback(t('settings.accounts.relayAgyDisabled'));
            })
          }
          newApiState={newApiState}
          onSaveManagement={(id, input) =>
            void runAction(async () => {
              const res = await api.setRelayManagementCredential(id, input);
              setSnapshot((prev) => (prev ? { ...prev, relays: res.stations, agyRelay: res.agyRelay } : prev));
              setFeedback(input.clear ? t('settings.accounts.newapi.mgmtClearedFeedback') : t('settings.accounts.newapi.mgmtSavedFeedback'));
              await refreshNewApi(id);
            })
          }
          onRefreshNewApi={(id) => void refreshNewApi(id)}
          onLoadNewApiPricing={(id) =>
            void runAction(async () => {
              const pricing = await api.getNewApiPricing(id);
              setNewApiState((prev) => ({ ...prev, [id]: { ...prev[id], pricing } }));
            })
          }
          onBindNewApiToken={(id, tokenId, mode, openWritebackAfter) =>
            void runAction(async () => {
              const res = await api.bindNewApiToken(id, tokenId, { mode });
              setSnapshot((prev) => (prev ? { ...prev, relays: res.stations, agyRelay: res.agyRelay } : prev));
              setFeedback(
                mode === 'create_sibling'
                  ? t('settings.accounts.newapi.tokenSiblingFeedback', { name: res.station.name })
                  : t('settings.accounts.newapi.tokenBoundFeedback', { name: res.station.name }),
              );
              if (openWritebackAfter) {
                setWritebackStationId(res.station.id);
                setWritebackPreview(null);
                void refreshWritebackBackups();
              }
            })
          }
          writebackStationId={writebackStationId}
          writebackPreview={writebackPreview}
          writebackBackups={writebackBackups}
          writebackErrorCode={writebackErrorCode}
          writebackErrorMessage={writebackErrorMessage}
          onOpenWriteback={(id) => {
            setWritebackStationId(id);
            setWritebackPreview(null);
            setWritebackErrorCode(null);
            setWritebackErrorMessage(null);
            void refreshWritebackBackups();
          }}
          onCloseWriteback={() => { setWritebackStationId(null); setWritebackPreview(null); }}
          onPreviewWriteback={(id, targets) =>
            void (async () => {
              setWritebackErrorCode(null);
              setWritebackErrorMessage(null);
              try {
                setWritebackPreview(await api.previewCliWriteback(id, targets));
              } catch (cause) {
                setWritebackErrorCode(cause instanceof ApiError ? cause.code ?? null : null);
                setWritebackErrorMessage(errorMessage(cause, 'Preview failed'));
              }
            })()
          }
          onApplyWriteback={(input) =>
            void runAction(async () => {
              try {
                const res = await api.applyCliWriteback(input.stationId, {
                  targets: input.targets,
                  expectedDigests: input.expectedDigests,
                  confirmed: input.confirmed,
                });
                setSnapshot((prev) => (prev ? { ...prev, relays: res.stations, agyRelay: res.agyRelay } : prev));
                setWritebackPreview(null);
                setFeedback(t('settings.accounts.writeback.appliedFeedback', { targets: res.appliedTargets.join(', ') }));
                await refreshWritebackBackups();
              } catch (cause) {
                setWritebackErrorCode(cause instanceof ApiError ? cause.code ?? null : null);
                setWritebackErrorMessage(errorMessage(cause, 'Writeback failed'));
                throw cause;
              }
            })
          }
          onRefreshWritebackBackups={() => void refreshWritebackBackups()}
          onRollbackWriteback={(input) =>
            void runAction(async () => {
              try {
                const res = await api.rollbackCliWriteback(input);
                setSnapshot((prev) => (prev ? { ...prev, relays: res.stations, agyRelay: res.agyRelay } : prev));
                setWritebackPreview(null);
                setFeedback(t('settings.accounts.writeback.rolledBackFeedback', { backupId: res.backupId }));
              } catch (cause) {
                setWritebackErrorCode(cause instanceof ApiError ? cause.code ?? null : null);
                setWritebackErrorMessage(errorMessage(cause, 'Rollback failed'));
                throw cause;
              }
            })
          }
        />
      ) : null}

      {showAgy ? (
        <AgyAccountsSection
          agy={snapshot.agy}
          busy={busy}
          restartRunning={restartRunning}
          onToggleRestartRunning={setRestartRunning}
          onSwitch={(account: AgyAccountSummary) =>
            void runAction(async () => {
              const res = await api.switchAgyAccount(account.id, restartRunning);
              setSnapshot(res.snapshot);
              setFeedback(t('settings.accounts.feedbackSwitched', { email: res.switchedToEmail }));
            })
          }
          onRefresh={() =>
            void runAction(async () => {
              const res = await api.refreshAgyQuotas();
              setSnapshot(res.snapshot);
              setFeedback(
                res.refreshed
                  ? t('settings.accounts.feedbackRefreshed')
                  : t('settings.accounts.feedbackRefreshedWarn', {
                      detail: res.warning ?? '',
                    }),
              );
            })
          }
          onSnapshotCurrent={() =>
            void runAction(async () => {
              const res = await api.snapshotCurrentAgyAccount();
              setSnapshot(res.snapshot);
            })
          }
          onUpdateTier={(accountId, subscriptionTier) =>
            void runAction(async () => {
              const res = await api.updateAgyAccountTier(accountId, subscriptionTier);
              setSnapshot(res.snapshot);
              const updatedTier = res.snapshot.agy.accounts.find(
                (a) => a.id === accountId,
              )?.subscriptionTier;
              setFeedback(
                subscriptionTier
                  ? t('settings.accounts.feedbackTierUpdated', {
                      tier: updatedTier ?? subscriptionTier,
                    })
                  : t('settings.accounts.feedbackTierReset'),
              );
            })
          }
          onDelete={(account: AgyAccountSummary) =>
            void runAction(async () => {
              const res = await api.deleteAgyAccount(account.id);
              setSnapshot(res.snapshot);
            })
          }
        />
      ) : null}

      {showCodex ? (
        <CodexAccountsSection
          codex={snapshot.codex}
          busy={busy}
          onOpenRelays={() => setActiveTab('relays')}
          onSnapshotCurrent={() =>
            void runAction(async () => {
              const res = await api.snapshotCurrentCodexAccount();
              setSnapshot(res.snapshot);
            })
          }
          onAddApiKey={(label, apiKey) =>
            void runAction(async () => {
              const res = await api.addCodexApiKeyAccount(label, apiKey);
              setSnapshot(res.snapshot);
            })
          }
          onSwitch={(account: CodexAccountSummary) =>
            void runAction(async () => {
              const res = await api.switchCodexAccount(account.id);
              setSnapshot(res.snapshot);
              setFeedback(t('settings.accounts.feedbackCodexSwitched'));
            })
          }
          onRename={(id, label) =>
            void runAction(async () => {
              const res = await api.renameCodexAccount(id, label);
              setSnapshot(res.snapshot);
            })
          }
          onDelete={(account: CodexAccountSummary) =>
            void runAction(async () => {
              const res = await api.deleteCodexAccount(account.id);
              setSnapshot(res.snapshot);
            })
          }
        />
      ) : null}

      {showClaude ? (
        <ClaudeAccountsSection
          claude={
            snapshot.claude ?? { currentPresent: false, activeAccountId: null, accounts: [] }
          }
          busy={busy}
          onOpenRelays={() => setActiveTab('relays')}
          onSnapshotCurrent={() =>
            void runAction(async () => {
              const res = await api.snapshotCurrentClaudeAccount();
              setSnapshot(res.snapshot);
            })
          }
          onSwitch={(account) =>
            void runAction(async () => {
              const res = await api.switchClaudeAccount(account.id);
              setSnapshot(res.snapshot);
              setFeedback(t('settings.accounts.feedbackClaudeSwitched'));
            })
          }
          onRename={(id, label) =>
            void runAction(async () => {
              const res = await api.renameClaudeAccount(id, label);
              setSnapshot(res.snapshot);
            })
          }
          onDelete={(account) =>
            void runAction(async () => {
              const res = await api.deleteClaudeAccount(account.id);
              setSnapshot(res.snapshot);
            })
          }
        />
      ) : null}

      {showAgy ? (
        <AutoSwitchPolicyCard
          autoSwitch={snapshot.autoSwitch}
          busy={busy}
          onSavePolicy={(patch) =>
            void runAction(async () => {
              const res = await api.updateAutoSwitchConfig(patch);
              setSnapshot(res.snapshot);
              setFeedback(t('settings.accounts.feedbackPolicySaved'));
            })
          }
          onCheckNow={() =>
            void runAction(async () => {
              const res = await api.checkAutoSwitchNow();
              setSnapshot(res.snapshot);
              setFeedback(
                res.switched && res.switchedToEmail
                  ? t('settings.accounts.feedbackCheckSwitched', {
                      email: res.switchedToEmail,
                    })
                  : t('settings.accounts.feedbackCheckHealthy'),
              );
            })
          }
        />
      ) : null}
      </div>
    </div>
  );
}
