import { useState } from 'react';
import { api, type Host } from '../../lib/api';
import { applyLocalHostSetup } from '../../lib/localSetup';
import { useT } from '../../i18n/store';
import { messageOf } from './sessionEvents';

type CliProbe = {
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

  const checkCliForHost = async (host: Host) => {
    setCliProbe({
      status: 'checking',
      detail: t('console.cli.checking', { name: host.name }),
    });
    try {
      const result = await api.providerCapabilities(host.id);
      const available = result.providers.filter(
        (provider) => provider.availability === 'available',
      );
      if (available.length > 0) {
        const providers = available
          .map((provider) =>
            provider.provider === 'claude-code'
              ? t('console.cli.providerClaude')
              : provider.provider.toUpperCase(),
          )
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
        detail: messageOf(cause, t('console.error.checkCli', { name: host.name })),
      });
    }
  };

  const checkCli = async () => {
    const visibleHosts = hosts.filter((host) => host.enabled !== false);
    const host =
      visibleHosts.find((entry) => entry.kind === 'local' || entry.kind === 'agent') ??
      visibleHosts[0] ??
      null;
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
