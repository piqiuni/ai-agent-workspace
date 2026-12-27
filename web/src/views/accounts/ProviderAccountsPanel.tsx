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

function errorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function ProviderAccountsPanel({
  initialSnapshot = null,
}: {
  initialSnapshot?: ProviderAccountsSnapshot | null;
}) {
  const { t } = useT();
  const [snapshot, setSnapshot] = useState<ProviderAccountsSnapshot | null>(initialSnapshot);
  const [loading, setLoading] = useState(initialSnapshot === null);
  const [busy, setBusy] = useState(false);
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

  return (
    <div
      className="provider-accounts-panel"
      data-settings-section="provider-accounts"
      data-testid="provider-accounts-panel"
    >
      {feedback ? (
        <div className="provider-auth-feedback" role="status">
          {feedback}
        </div>
      ) : null}
      <FieldError>{error}</FieldError>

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

      <CodexAccountsSection
        codex={snapshot.codex}
        busy={busy}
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
        onAddRelay={(payload) =>
          void runAction(async () => {
            const res = await api.addCodexRelayAccount(payload);
            setSnapshot(res.snapshot);
            if (res.syncWarnings && res.syncWarnings.length > 0) {
              setFeedback(
                t('settings.accounts.feedbackRelaySyncWarn', {
                  detail: res.syncWarnings.join('; '),
                }),
              );
            }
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

      <ClaudeAccountsSection
        claude={
          snapshot.claude ?? { currentPresent: false, activeAccountId: null, accounts: [] }
        }
        busy={busy}
        onSnapshotCurrent={() =>
          void runAction(async () => {
            const res = await api.snapshotCurrentClaudeAccount();
            setSnapshot(res.snapshot);
          })
        }
        onAddRelay={(payload) =>
          void runAction(async () => {
            const res = await api.addClaudeRelayAccount(payload);
            setSnapshot(res.snapshot);
            if (res.syncWarnings && res.syncWarnings.length > 0) {
              setFeedback(
                t('settings.accounts.feedbackRelaySyncWarn', {
                  detail: res.syncWarnings.join('; '),
                }),
              );
            }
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
    </div>
  );
}
