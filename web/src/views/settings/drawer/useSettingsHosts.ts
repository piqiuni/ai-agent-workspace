import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  type Host,
  type HostProviderAuthMatrix,
  type HostTelemetry,
  type ProbeResult,
} from '../../../lib/api';
import {
  batchItems,
  environmentDetailedCounts,
  telemetryTargets,
} from '../../../lib/environmentsSummary';
import { formatProviderRefreshFeedback, localizeHostError } from '../../../lib/hostErrorLocale';
import {
  overlayHosts,
  reconcileHostOverlay,
  recordHostOverlay,
  type HostOverlay,
} from '../../../lib/hostOverlay';
import { providerAuthTargets } from '../../../lib/providerAuth';
import {
  telemetryPollingIntervalMs,
  telemetryRequestTtlMs,
  useTelemetryPrefs,
} from '../../../lib/telemetryPrefs';
import { createTelemetryPoller } from '../../../lib/telemetryPolling';
import type { Translator } from '../../../i18n/store';
import { messageOf } from './helpers';

export function useSettingsHosts({
  hosts,
  onSetHostEnabled,
  setBusy,
  setError,
  t,
}: {
  hosts: Host[];
  onSetHostEnabled: (host: Host, enabled: boolean) => Promise<Host>;
  setBusy: (busy: boolean) => void;
  setError: (error: string) => void;
  t: Translator['t'];
}) {
  const [telemetry, setTelemetry] = useState<Record<string, HostTelemetry | null>>({});
  const [probes, setProbes] = useState<Record<string, ProbeResult>>({});
  const [samplingResources, setSamplingResources] = useState(false);
  const [probeBusyId, setProbeBusyId] = useState<string | null>(null);
  const [providerAuth, setProviderAuth] = useState<HostProviderAuthMatrix | null>(null);
  const [providerAuthBusy, setProviderAuthBusy] = useState(false);
  const [providerAuthBusyTarget, setProviderAuthBusyTarget] = useState<string | null>(null);
  const [providerAuthFeedback, setProviderAuthFeedback] = useState('');
  const [providerAuthError, setProviderAuthError] = useState('');
  // Probe and toggle results replace the prop snapshot they were based on.
  const [hostOverlay, setHostOverlay] = useState<HostOverlay>({});
  // Single-flight guard prevents overlapping telemetry batches from piling up.
  const resourceInFlightRef = useRef<Promise<void> | null>(null);
  const resourceRun = useRef(0);
  const autoRefreshedHostsRef = useRef(new Set<string>());
  const { prefs: telemetryPrefs } = useTelemetryPrefs();
  const telemetryTtlMs = telemetryRequestTtlMs(telemetryPrefs);
  const telemetryPollMs = telemetryPollingIntervalMs(telemetryPrefs);
  const displayHosts = overlayHosts(hosts, hostOverlay);
  const displayHostsRef = useRef(displayHosts);
  displayHostsRef.current = displayHosts;
  const hostCounts = environmentDetailedCounts(displayHosts, telemetry);

  // A parent revision wins over a probe result recorded against older props.
  useEffect(() => {
    setHostOverlay((current) => reconcileHostOverlay(hosts, current));
  }, [hosts]);

  // Passive read: this loads the Gateway's cached CLI results and never asks a
  // Host to run anything. Refresh is a separate, explicit action.
  const hostRevisionKey = hosts
    .map((host) => `${host.id}:${host.configRevision ?? ''}`)
    .join(',');
  useEffect(() => {
    let active = true;
    setProviderAuthBusy(true);
    setProviderAuthError('');
    void api
      .hostProviderAuth()
      .then((matrix) => {
        if (!active) return;
        setProviderAuth(matrix);
        const autoHostIds = matrix.groups
          .filter((group) => {
            if (autoRefreshedHostsRef.current.has(group.hostId)) return false;
            const host = displayHostsRef.current.find((entry) => entry.id === group.hostId);
            if (host && host.enabled === false) return false;
            return group.providers.some(
              (provider) =>
                provider.availability === null ||
                provider.stale === true ||
                (provider.availability === 'available' &&
                  (provider.loginStatus === 'unknown' || provider.loginStatus === null)),
            );
          })
          .map((group) => group.hostId);
        if (autoHostIds.length > 0) {
          for (const id of autoHostIds) autoRefreshedHostsRef.current.add(id);
          const targets = providerAuthTargets(matrix, autoHostIds);
          if (targets.length > 0) {
            void api
              .refreshHostProviderAuth(targets)
              .then(() => api.hostProviderAuth())
              .then((refreshed) => {
                if (active) setProviderAuth(refreshed);
              })
              .catch(() => {
                /* background refresh failure preserves cached matrix */
              });
          }
        }
      })
      .catch((cause: unknown) => {
        if (active) {
          setProviderAuthError(
            localizeHostError(
              messageOf(cause, t('settings.error.loadProviderAuth')),
              t,
            ),
          );
        }
      })
      .finally(() => {
        if (active) setProviderAuthBusy(false);
      });
    return () => {
      active = false;
    };
  }, [hostRevisionKey]);

  const sampleResources = useCallback(
    async (fresh = false) => {
      if (resourceInFlightRef.current) {
        if (!fresh) return resourceInFlightRef.current;
        await resourceInFlightRef.current;
      }
      const targets = telemetryTargets(displayHostsRef.current);
      if (targets.length === 0) return;
      const run = ++resourceRun.current;
      setSamplingResources(true);
      const task = (async () => {
        try {
          for (const group of batchItems(targets, 2)) {
            const results = await Promise.all(
              group.map(async (id): Promise<[string, HostTelemetry | null]> => {
                try {
                  return [
                    id,
                    (await api.hostTelemetry(id, { fresh, ttlMs: telemetryTtlMs })).telemetry,
                  ];
                } catch {
                  return [id, null];
                }
              }),
            );
            if (run !== resourceRun.current) return;
            setTelemetry((known) => {
              const next = { ...known };
              for (const [id, sample] of results) next[id] = sample;
              return next;
            });
          }
        } finally {
          if (run === resourceRun.current) setSamplingResources(false);
        }
      })();
      resourceInFlightRef.current = task;
      try {
        await task;
      } finally {
        if (resourceInFlightRef.current === task) {
          resourceInFlightRef.current = null;
        }
      }
    },
    [telemetryTtlMs],
  );

  // Auto-sample telemetry on mount, pause in hidden tabs, and keep single-flight.
  useEffect(() => {
    const poller = createTelemetryPoller({
      intervalMs: telemetryPollMs,
      poll: () => sampleResources(false),
    });
    return () => poller.dispose();
  }, [hostRevisionKey, telemetryPollMs, sampleResources]);

  const refreshProviderAuth = async (hostIds?: string[]) => {
    const targets = providerAuthTargets(providerAuth, hostIds);
    if (targets.length === 0 || providerAuthBusy) return;
    setProviderAuthBusy(true);
    setProviderAuthBusyTarget(hostIds && hostIds.length === 1 ? hostIds[0]! : 'all');
    setProviderAuthError('');
    setProviderAuthFeedback('');
    try {
      await api.refreshHostProviderAuth(targets);
      const refreshed = await api.hostProviderAuth();
      setProviderAuth(refreshed);
      setProviderAuthFeedback(
        formatProviderRefreshFeedback(refreshed.groups, hostIds, t),
      );
    } catch (cause) {
      setProviderAuthError(
        localizeHostError(
          messageOf(cause, t('settings.error.refreshProviderAuth')),
          t,
        ),
      );
    } finally {
      setProviderAuthBusy(false);
      setProviderAuthBusyTarget(null);
    }
  };

  const toggleHost = async (base: Host, host: Host) => {
    setBusy(true);
    setError('');
    try {
      const updated = await onSetHostEnabled(host, host.enabled === false);
      setHostOverlay((current) => recordHostOverlay(current, base, updated));
      if (updated.enabled !== false) {
        try {
          const sample = await api.hostTelemetry(updated.id);
          setTelemetry((current) => ({ ...current, [updated.id]: sample.telemetry }));
        } catch {
          setTelemetry((current) => ({ ...current, [updated.id]: null }));
        }
      }
      try {
        setProviderAuth(await api.hostProviderAuth());
      } catch {
        // The next drawer open retries the passive matrix; the toggle itself
        // already succeeded.
      }
    } catch (cause) {
      setError(messageOf(cause, t('settings.error.updateHost', { name: host.name })));
    } finally {
      setBusy(false);
    }
  };

  const probeHost = async (base: Host, host: Host) => {
    if (probeBusyId || host.enabled === false) return;
    setProbeBusyId(host.id);
    setError('');
    try {
      const result = await api.probeHost(host.id);
      setProbes((current) => ({ ...current, [host.id]: result }));
      try {
        const refreshed = await api.hosts();
        const resolved = refreshed.hosts.find((entry) => entry.id === base.id);
        if (resolved) {
          setHostOverlay((current) => recordHostOverlay(current, base, resolved));
        }
      } catch {
        // The probe result stays visible even if the host list refresh fails.
      }
      try {
        const sample = await api.hostTelemetry(host.id);
        setTelemetry((current) => ({ ...current, [host.id]: sample.telemetry }));
      } catch {
        setTelemetry((current) => ({ ...current, [host.id]: null }));
      }
      try {
        setProviderAuth(await api.hostProviderAuth());
      } catch {
        // Passive matrix refresh is best-effort after probing connectivity.
      }
    } catch (cause) {
      setError(messageOf(cause, t('settings.error.probeHost', { name: host.name })));
    } finally {
      setProbeBusyId(null);
    }
  };

  return {
    displayHosts,
    hostCounts,
    telemetry,
    probes,
    samplingResources,
    probeBusyId,
    providerAuth,
    providerAuthBusy,
    providerAuthBusyTarget,
    providerAuthFeedback,
    providerAuthError,
    sampleResources,
    toggleHost,
    probeHost,
    refreshProviderAuth,
  };
}
