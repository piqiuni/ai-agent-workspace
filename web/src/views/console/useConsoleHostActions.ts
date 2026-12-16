import { useCallback, useEffect, useState } from 'react';
import {
  api,
  type Host,
  type HostProviderAuthGroup,
  type ProviderId,
} from '../../lib/api';
import { localizeHostError } from '../../lib/hostErrorLocale';
import { applyLocalHostSetup } from '../../lib/localSetup';
import { useT, type Translator } from '../../i18n/store';
import { enabledHostProviderIds } from '../../lib/hostProviders';
import { messageOf } from './sessionEvents';

export type CliProbe = {
  status: 'unknown' | 'ready' | 'missing' | 'checking';
  detail: string;
};

export interface ConsoleHostActions {
  localSetupBusy: boolean;
  cliProbe: CliProbe;
  setUpLocalHost: () => Promise<void>;
  checkCli: () => Promise<void>;
  setHostEnabled: (host: Host, enabled: boolean) => Promise<Host>;
}

function providerDisplayLabel(provider: ProviderId, t: Translator['t']): string {
  if (provider === 'claude-code') return t('console.cli.providerClaude');
  if (provider === 'agy') return t('console.cli.providerAgy');
  return t('console.cli.providerCodex');
}

export function summarizeHydratedCliProbe(
  hostName: string,
  group: HostProviderAuthGroup | null,
  t: Translator['t'],
): CliProbe | null {
  if (!group) return null;
  const checked = group.providers.filter((entry) => entry.availability !== null);
  if (checked.length === 0) return null;

  const available = checked.filter((entry) => entry.availability === 'available');
  if (available.length > 0) {
    const providers = available
      .map((entry) => providerDisplayLabel(entry.provider, t))
      .join(' + ');
    return {
      status: 'ready',
      detail: t('console.cli.ready', { providers, name: hostName }),
    };
  }
  return {
    status: 'missing',
    detail: t('console.cli.none', { name: hostName }),
  };
}

function selectPrimaryHost(hosts: readonly Host[]): Host | null {
  const visible = hosts.filter((host) => host.enabled !== false);
  return (
    visible.find((entry) => entry.kind === 'local') ??
    visible.find((entry) => entry.kind === 'agent') ??
    visible[0] ??
    null
  );
}

export function useConsoleHostActions({
  hosts,
  setHosts,
  selectedHostId,
  setSelectedHostId,
  setSelectedSessionId,
  setSession,
  setError,
}: {
  hosts: Host[];
  setHosts: (update: (current: Host[]) => Host[]) => void;
  selectedHostId: string | null;
  setSelectedHostId: (hostId: string | null) => void;
  setSelectedSessionId: (sessionId: string | null) => void;
  setSession: (session: null) => void;
  setError: (message: string) => void;
}): ConsoleHostActions {
  const { t } = useT();
  const [localSetupBusy, setLocalSetupBusy] = useState(false);
  const [cliProbe, setCliProbe] = useState<CliProbe>({
    status: 'unknown',
    detail: t('console.cli.notChecked'),
  });

  const primaryHost = selectPrimaryHost(hosts);
  const primaryHostKey = primaryHost
    ? `${primaryHost.id}:${primaryHost.name}:${primaryHost.configRevision ?? ''}`
    : '';

  // Hydrate persisted SQLite CLI probes on startup so returning users never
  // see "Not checked yet" when the Gateway already persisted CLI status.
  useEffect(() => {
    if (!primaryHost) return;
    let active = true;
    void api
      .hostProviderAuth()
      .then((matrix) => {
        if (!active) return;
        const group =
          matrix.groups.find((entry) => entry.hostId === primaryHost.id) ?? null;
        const hydrated = summarizeHydratedCliProbe(primaryHost.name, group, t);
        if (hydrated) {
          setCliProbe(hydrated);
        }
        // Trigger background stale-while-revalidate if any persisted row is stale.
        const staleProviders =
          group?.providers.filter((entry) => entry.stale).map((entry) => entry.provider) ??
          [];
        if (staleProviders.length > 0 && (primaryHost.kind === 'local' || primaryHost.kind === 'ssh')) {
          void Promise.allSettled(
            staleProviders.map((provider) =>
              api.probeProvider(primaryHost.id, provider, { force: false }),
            ),
          );
        }
      })
      .catch(() => {
        /* passive hydration is best-effort */
      });
    return () => {
      active = false;
    };
  }, [primaryHostKey, t]);

  const checkCliForHost = useCallback(
    async (host: Host) => {
      setCliProbe({
        status: 'checking',
        detail: t('console.cli.checking', { name: host.name }),
      });
      try {
        if (host.kind === 'local' || host.kind === 'ssh') {
          const providersToCheck = enabledHostProviderIds(host);
          if (providersToCheck.length === 0) {
            setCliProbe({
              status: 'unknown',
              detail: t('console.cli.noProviders', { name: host.name }),
            });
            return;
          }
          await api.refreshHostProviderAuth(
            providersToCheck.map((provider) => ({ hostId: host.id, provider })),
          );
          const matrix = await api.hostProviderAuth();
          const group =
            matrix.groups.find((entry) => entry.hostId === host.id) ?? null;
          const summary = summarizeHydratedCliProbe(host.name, group, t);
          if (summary) {
            setCliProbe(summary);
            return;
          }
        }
        const result = await api.providerCapabilities(host.id);
        const available = result.providers.filter(
          (provider) =>
            (provider.probe?.availability ?? provider.availability) === 'available',
        );
        if (available.length > 0) {
          const providers = available
            .map((provider) => providerDisplayLabel(provider.provider, t))
            .join(' + ');
          setCliProbe({
            status: 'ready',
            detail: t('console.cli.ready', { providers, name: host.name }),
          });
        } else {
          setCliProbe({
            status: 'missing',
            detail: t('console.cli.none', { name: host.name }),
          });
        }
      } catch (cause) {
        setCliProbe({
          status: 'missing',
          detail: localizeHostError(
            messageOf(cause, t('console.error.checkCli', { name: host.name })),
            t,
          ),
        });
      }
    },
    [t],
  );

  const setUpLocalHost = async () => {
    if (localSetupBusy) return;
    setLocalSetupBusy(true);
    setError('');
    try {
      await applyLocalHostSetup(
        api.ensureLocalHost,
        (host) =>
          setHosts((current) =>
            current.some((entry) => entry.id === host.id)
              ? current.map((entry) => (entry.id === host.id ? host : entry))
              : [...current, host],
          ),
        checkCliForHost,
      );
    } catch (cause) {
      setError(messageOf(cause, t('console.error.setupLocal')));
    } finally {
      setLocalSetupBusy(false);
    }
  };

  const checkCli = async () => {
    const host = selectPrimaryHost(hosts);
    if (!host) {
      setCliProbe({
        status: 'missing',
        detail: t('console.cli.noHost'),
      });
      return;
    }
    await checkCliForHost(host);
  };

  const setHostEnabled = async (host: Host, enabled: boolean): Promise<Host> => {
    const result = await api.updateHost(host.id, { enabled });
    setHosts((current) =>
      current.map((entry) => (entry.id === result.host.id ? result.host : entry)),
    );
    if (!enabled && selectedHostId === host.id) {
      setSelectedHostId(null);
      setSelectedSessionId(null);
      setSession(null);
    }
    return result.host;
  };

  return {
    localSetupBusy,
    cliProbe,
    setUpLocalHost,
    checkCli,
    setHostEnabled,
  };
}
