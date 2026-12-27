import { useCallback, useEffect, useState } from 'react';
import {
  api,
  ApiError,
  type AgyAccountSummary,
  type CodexAccountSummary,
  type ProviderAccountsSnapshot,
} from '../../lib/api';
import { FieldError, Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';
import { AgyAccountsSection } from './AgyAccountsSection';
import { CodexAccountsSection } from './CodexAccountsSection';
import { ClaudeAccountsSection } from './ClaudeAccountsSection';
import { AutoSwitchPolicyCard } from './AutoSwitchPolicyCard';
import { RelayStationsSection } from './RelayStationsSection';

export type ProviderAccountsTab = 'relays' | 'agy' | 'codex' | 'claude' | 'all';

function errorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function ProviderAccountsPanel({
  initialSnapshot = null,
  initialTab = 'relays',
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
    { id: 'relays', label: t('settings.accounts.tabRelays') },
    { id: 'agy', label: t('settings.accounts.tabAgy') },
    { id: 'codex', label: t('settings.accounts.tabCodex') },
    { id: 'claude', label: t('settings.accounts.tabClaude') },
    { id: 'all', label: t('settings.accounts.tabAll') },
  ];

  const showRelays = activeTab === 'relays' || activeTab === 'all';
  const showAgy = activeTab === 'agy' || activeTab === 'all';
  const showCodex = activeTab === 'codex' || activeTab === 'all';
  const showClaude = activeTab === 'claude' || activeTab === 'all';

  return (
    <div
      className="provider-accounts-panel"
      data-settings-section="provider-accounts"
      data-testid="provider-accounts-panel"
    >
      <div className="segmented" role="tablist" data-testid="provider-accounts-tabs">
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
  );
}
