import * as React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileDown, Plus, Server } from 'lucide-react';
import {
  api,
  type Host,
  type HostProviderAuthGroup,
  type HostProviderAuthMatrix,
  type HostTelemetry,
  type ProbeResult,
  type ProfileV1,
  type ProviderId,
  type ServiceInfo,
  type User,
} from '../../lib/api';
import {
  environmentDetailedCounts,
  environmentSummaryLabel,
  probeSummary,
  telemetryTargets,
  telemetryStatusLabel,
} from '../../lib/environmentsSummary';
import { localizeHostError } from '../../lib/hostErrorLocale';
import { PROVIDER_AUTH_LABELS, providerAuthBadge } from '../../lib/providerAuth';
import {
  CLI_PROBE_TIMEOUT_MS,
  HOST_PROBE_TIMEOUT_MS,
  HOST_TELEMETRY_TIMEOUT_MS,
  disabledJob,
  failJob,
  finishJob,
  idleJob,
  isHostActionable,
  jobPhaseForFailure,
  mergeHostProviderAuthMatrix,
  mergeProviderProbe,
  messageOf,
  probeResultJobPhase,
  providerAuthRowFromProbe,
  providerProbeJobPhase,
  skipJob,
  startJob,
  telemetryStatusJobPhase,
  type HostJobState,
} from '../../lib/hostStatusJobs';
import {
  telemetryGraceMs,
  telemetryPollingIntervalMs,
  telemetryRequestTtlMs,
  useTelemetryPrefs,
} from '../../lib/telemetryPrefs';
import { createTelemetryPoller } from '../../lib/telemetryPolling';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';
import '../../i18n/wp11SyncCatalogs';
import { HostResourceCard } from './HostResourceCard';
import { readTelemetryPayload } from './telemetryError';
import { NodesPairingSection } from './NodesPairingSection';
import { NodesProfilesSection } from './NodesProfilesSection';
import { NodesSecretBundlesSection } from './NodesSecretBundlesSection';
import { NodesWebServicesCard } from './NodesWebServicesCard';
import { TelemetryIntervalBar } from './TelemetryIntervalBar';

export interface NodesRemoteViewProps {
  user: User;
  hosts: Host[];
  services: ServiceInfo[];
  onAddHost: () => void;
  onImportSshConfig: () => void;
  onEditHost: (host: Host) => void;
  onSetHostEnabled: (host: Host, enabled: boolean) => Promise<Host>;
  onOpenHostTerminal?: (host: Host) => void;
  onOpenServiceTab: (service: ServiceInfo) => void;
  onOpenServices: () => void;
  onOpenSettings: () => void;
  initialTelemetry?: Record<string, HostTelemetry | null>;
}

function isLoading(job?: HostJobState): boolean {
  return job?.phase === 'loading';
}

/**
 * Full-canvas Nodes & Remote dashboard (Activity Bar domain ③).
 * Telemetry, connectivity probes, CLI probes, and Host actions keep independent
 * per-Host state so one slow remote machine never serializes the whole page.
 */
export function NodesRemoteView({
  user,
  hosts,
  services,
  onAddHost,
  onImportSshConfig,
  onEditHost,
  onSetHostEnabled,
  onOpenHostTerminal,
  onOpenServiceTab,
  onOpenServices,
  onOpenSettings,
  initialTelemetry,
}: NodesRemoteViewProps) {
  const { t } = useT();
  const [telemetry, setTelemetry] = useState<Record<string, HostTelemetry | null>>(
    () => initialTelemetry ?? {},
  );
  const [telemetryJobs, setTelemetryJobs] = useState<Record<string, HostJobState>>({});
  const [probes, setProbes] = useState<Record<string, ProbeResult | null>>({});
  const [probeJobs, setProbeJobs] = useState<Record<string, HostJobState>>({});
  const [cliGroupsByHost, setCliGroupsByHost] = useState<Record<string, HostProviderAuthGroup>>({});
  const [cliProviderJobs, setCliProviderJobs] = useState<
    Record<string, Partial<Record<ProviderId, HostJobState>>>
  >({});
  const [cliMatrixJob, setCliMatrixJob] = useState<HostJobState>(() => idleJob());
  const [toggleBusyByHost, setToggleBusyByHost] = useState<Record<string, boolean>>({});
  const [toggleErrorByHost, setToggleErrorByHost] = useState<Record<string, string>>({});
  const [profiles, setProfiles] = useState<ProfileV1[]>([]);
  const { prefs: telemetryPrefs, setIntervalSec, togglePaused, toggleMetric } = useTelemetryPrefs();
  const autoRefreshedSshRef = useRef(new Set<string>());
  const cliGroupsRef = useRef(cliGroupsByHost);
  cliGroupsRef.current = cliGroupsByHost;
  const telemetryControllersRef = useRef(new Map<string, AbortController>());
  const telemetryTimersRef = useRef(new Map<string, number>());
  const probeControllersRef = useRef(new Map<string, AbortController>());
  const probeTimersRef = useRef(new Map<string, number>());
  const cliControllersRef = useRef(new Map<string, AbortController>());
  const cliTimersRef = useRef(new Map<string, number>());
  const skippedTelemetryRef = useRef(new Set<string>());
  const followUpTimersRef = useRef(new Map<string, number>());
  const sshFollowUpCountRef = useRef(new Map<string, number>());
  const localGpuFollowUpDoneRef = useRef(new Set<string>());
  const requestTtlMs = telemetryRequestTtlMs(telemetryPrefs);
  const pollMs = telemetryPollingIntervalMs(telemetryPrefs);
  const graceMs = telemetryGraceMs(telemetryPrefs);

  const counts = useMemo(
    () => environmentDetailedCounts(hosts, telemetry),
    [hosts, telemetry],
  );
  const telemetryBusy = hosts.some((host) => isLoading(telemetryJobs[host.id]));

  useEffect(() => {
    return () => {
      for (const [id, controller] of telemetryControllersRef.current) {
        telemetryControllersRef.current.delete(id);
        controller.abort('unmount');
      }
      for (const [id, controller] of probeControllersRef.current) {
        probeControllersRef.current.delete(id);
        controller.abort('unmount');
      }
      for (const [key, controller] of cliControllersRef.current) {
        cliControllersRef.current.delete(key);
        controller.abort('unmount');
      }
      for (const timer of telemetryTimersRef.current.values()) window.clearTimeout(timer);
      for (const timer of probeTimersRef.current.values()) window.clearTimeout(timer);
      for (const timer of cliTimersRef.current.values()) window.clearTimeout(timer);
      for (const timer of followUpTimersRef.current.values()) window.clearTimeout(timer);
      followUpTimersRef.current.clear();
    };
  }, []);

  const probeCliProvider = useCallback(
    async (
      host: Host,
      provider: ProviderId,
      existingGroup?: HostProviderAuthGroup | null,
    ): Promise<void> => {
      if (!isHostActionable(host)) return;
      const key = `${host.id}:${provider}`;
      if (cliControllersRef.current.has(key)) return;
      const controller = new AbortController();
      cliControllersRef.current.set(key, controller);
      const timeout = window.setTimeout(
        () => controller.abort('timeout'),
        CLI_PROBE_TIMEOUT_MS,
      );
      cliTimersRef.current.set(key, timeout);
      const groupAtStart = existingGroup ?? cliGroupsRef.current[host.id] ?? null;
      const knownRow = groupAtStart?.providers.find((row) => row.provider === provider);
      const cachedSuccessAt =
        knownRow && providerProbeJobPhase(knownRow) === 'success'
          ? knownRow.cachedAt
          : null;
      setCliProviderJobs((current) => ({
        ...current,
        [host.id]: {
          ...current[host.id],
          [provider]: startJob(
            current[host.id]?.[provider] ?? idleJob(cachedSuccessAt),
          ),
        },
      }));

      try {
        const result = await api.probeProvider(host.id, provider, {
          force: true,
          signal: controller.signal,
        });
        if (cliControllersRef.current.get(key) !== controller) return;
        const now = Date.now();
        const row = providerAuthRowFromProbe(result, now);
        setCliGroupsByHost((current) => ({
          ...current,
          [host.id]: mergeProviderProbe(
            current[host.id] ?? groupAtStart,
            host,
            result,
            now,
          ),
        }));
        setCliProviderJobs((current) => {
          const previous = current[host.id]?.[provider];
          const phase = providerProbeJobPhase(result);
          if (phase === 'success') {
            return {
              ...current,
              [host.id]: {
                ...current[host.id],
                [provider]: finishJob(previous, now, result.probedAt),
              },
            };
          }
          const badge = providerAuthBadge(row);
          const message =
            phase === 'timeout'
              ? t('shell.nodes.hosts.cliProbeTimedOut', {
                  provider: PROVIDER_AUTH_LABELS[row.provider],
                })
              : `${t('shell.nodes.hosts.cliProbeFailed', {
                  provider: PROVIDER_AUTH_LABELS[row.provider],
                })} · ${t(badge.detailKey)}`;
          return {
            ...current,
            [host.id]: {
              ...current[host.id],
              [provider]: failJob(previous, phase, message, now),
            },
          };
        });
      } catch (cause) {
        if (cliControllersRef.current.get(key) !== controller) return;
        const phase = jobPhaseForFailure(cause, controller.signal);
        setCliProviderJobs((current) => {
          const previous = current[host.id]?.[provider];
          if (phase === 'skipped') {
            return {
              ...current,
              [host.id]: { ...current[host.id], [provider]: skipJob(previous) },
            };
          }
          if (phase === 'disabled') {
            return {
              ...current,
              [host.id]: { ...current[host.id], [provider]: disabledJob(previous) },
            };
          }
          const message =
            phase === 'timeout'
              ? t('shell.nodes.hosts.cliProbeTimedOut', {
                  provider: PROVIDER_AUTH_LABELS[provider],
                })
              : localizeHostError(
                  messageOf(cause, t('settings.error.refreshProviderAuth')),
                  t,
                );
          return {
            ...current,
            [host.id]: {
              ...current[host.id],
              [provider]: failJob(previous, phase, message),
            },
          };
        });
      } finally {
        window.clearTimeout(timeout);
        if (cliControllersRef.current.get(key) === controller) {
          cliControllersRef.current.delete(key);
        }
        cliTimersRef.current.delete(key);
      }
    },
    [t],
  );

  const refreshHostCli = useCallback(
    async (
      host: Host,
      group: HostProviderAuthGroup | null = cliGroupsRef.current[host.id] ?? null,
    ): Promise<void> => {
      if (!isHostActionable(host) || !group || group.providers.length === 0) return;
      await Promise.allSettled(
        group.providers.map((row) => probeCliProvider(host, row.provider, group)),
      );
    },
    [probeCliProvider],
  );

  const loadProviderAuth = useCallback(async () => {
    setCliMatrixJob((previous) => startJob(previous));
    try {
      const matrix: HostProviderAuthMatrix = await api.hostProviderAuth();
      setCliGroupsByHost((current) => mergeHostProviderAuthMatrix(current, matrix));
      setCliMatrixJob((previous) => finishJob(previous));
      const staleGroups = matrix.groups.filter((group) => {
        if (autoRefreshedSshRef.current.has(group.hostId)) return false;
        const host = hosts.find((entry) => entry.id === group.hostId);
        if (!host || host.enabled === false) return false;
        return group.providers.some(
          (provider) =>
            provider.availability === null ||
            provider.stale === true ||
            (provider.availability === 'available' &&
              (provider.loginStatus === 'unknown' || provider.loginStatus === null)) ||
            (group.kind === 'ssh' &&
              (provider.availability === 'missing' || provider.availability === 'unsupported')),
        );
      });
      for (const group of staleGroups) {
        autoRefreshedSshRef.current.add(group.hostId);
        const host = hosts.find((entry) => entry.id === group.hostId);
        if (host) void refreshHostCli(host, group);
      }
    } catch (cause) {
      setCliMatrixJob((previous) =>
        failJob(
          previous,
          'error',
          localizeHostError(
            messageOf(cause, t('settings.error.loadProviderAuth')),
            t,
          ),
        ),
      );
    }
  }, [hosts, refreshHostCli, t]);

  useEffect(() => {
    void loadProviderAuth();
  }, [loadProviderAuth]);

  const sampleHost = useCallback(
    async (host: Host, fresh = false): Promise<void> => {
      if (!isHostActionable(host) || telemetryControllersRef.current.has(host.id)) return;
      if (!fresh && skippedTelemetryRef.current.has(host.id)) return;
      if (fresh) skippedTelemetryRef.current.delete(host.id);
      const controller = new AbortController();
      telemetryControllersRef.current.set(host.id, controller);
      const timeout = window.setTimeout(
        () => controller.abort('timeout'),
        HOST_TELEMETRY_TIMEOUT_MS,
      );
      telemetryTimersRef.current.set(host.id, timeout);
      setTelemetryJobs((current) => ({
        ...current,
        [host.id]: startJob(current[host.id] ?? idleJob()),
      }));
      try {
        const response = await api.hostTelemetry(host.id, {
          fresh,
          ttlMs: requestTtlMs,
          staleWhileRevalidate: !fresh,
          signal: controller.signal,
        });
        if (telemetryControllersRef.current.get(host.id) !== controller) return;
        const nextTelemetry = readTelemetryPayload(response);
        if (!nextTelemetry) throw new Error('Empty telemetry response');
        const isColdRefreshing =
          nextTelemetry.refreshState === 'refreshing' && nextTelemetry.sampledAt === null;
        if (isColdRefreshing) {
          const attempts = sshFollowUpCountRef.current.get(host.id) ?? 0;
          if (attempts < 2 && !followUpTimersRef.current.has(host.id)) {
            sshFollowUpCountRef.current.set(host.id, attempts + 1);
            const followUp = window.setTimeout(() => {
              followUpTimersRef.current.delete(host.id);
              void sampleHost(host, false);
            }, 2_000);
            followUpTimersRef.current.set(host.id, followUp);
          }
          // Keep loading state instead of flashing a premature error card while SSH warms.
          return;
        }
        sshFollowUpCountRef.current.delete(host.id);
        setTelemetry((current) => ({ ...current, [host.id]: nextTelemetry }));
        const hasMissingLocalMetric =
          nextTelemetry.gpu === null ||
          !(nextTelemetry.gpus && nextTelemetry.gpus.length > 0) ||
          nextTelemetry.network?.rxBytesPerSec == null;
        if (
          host.kind === 'local' &&
          nextTelemetry.status === 'fresh' &&
          hasMissingLocalMetric &&
          !localGpuFollowUpDoneRef.current.has(host.id) &&
          !followUpTimersRef.current.has(host.id)
        ) {
          localGpuFollowUpDoneRef.current.add(host.id);
          const followUp = window.setTimeout(() => {
            followUpTimersRef.current.delete(host.id);
            void sampleHost(host, false);
          }, 2_500);
          followUpTimersRef.current.set(host.id, followUp);
        }
        const now = Date.now();
        const statusPhase = telemetryStatusJobPhase(nextTelemetry.status);
        if (statusPhase === 'success') {
          setTelemetryJobs((current) => ({
            ...current,
            [host.id]: finishJob(
              current[host.id],
              now,
              nextTelemetry.sampledAt ?? now,
            ),
          }));
          return;
        }
        if (statusPhase === 'disabled') {
          setTelemetryJobs((current) => ({
            ...current,
            [host.id]: disabledJob(current[host.id], now),
          }));
          return;
        }
        setTelemetryJobs((current) => {
          const previous = current[host.id] ?? idleJob();
          const sampledAt = nextTelemetry.sampledAt;
          const lastSuccessAt =
            previous.lastSuccessAt ??
            (sampledAt !== null && sampledAt <= now ? sampledAt : null);
          const statusMessage =
            nextTelemetry.status === 'unsupported'
              ? t('settings.hosts.err.telemetryUnsupported')
              : telemetryStatusLabel(nextTelemetry.status, t);
          return {
            ...current,
            [host.id]: failJob(
              { ...previous, lastSuccessAt },
              'error',
              localizeHostError(nextTelemetry.error || statusMessage, t),
              now,
            ),
          };
        });
      } catch (cause) {
        if (telemetryControllersRef.current.get(host.id) !== controller) return;
        const phase = jobPhaseForFailure(cause, controller.signal);
        setTelemetryJobs((current) => {
          const previous = current[host.id] ?? idleJob();
          if (phase === 'skipped') {
            return { ...current, [host.id]: skipJob(previous) };
          }
          if (phase === 'disabled') {
            return { ...current, [host.id]: disabledJob(previous) };
          }
          const message =
            phase === 'timeout'
              ? t('shell.nodes.hosts.telemetryTimedOut')
              : localizeHostError(
                  messageOf(cause, t('settings.hosts.telemetryError')),
                  t,
                );
          return { ...current, [host.id]: failJob(previous, phase, message) };
        });
      } finally {
        window.clearTimeout(timeout);
        if (telemetryControllersRef.current.get(host.id) === controller) {
          telemetryControllersRef.current.delete(host.id);
        }
        telemetryTimersRef.current.delete(host.id);
      }
    },
    [requestTtlMs, t],
  );

  const sampleResources = useCallback(
    async (fresh = false) => {
      const targetIds = new Set(telemetryTargets(hosts));
      await Promise.allSettled(
        hosts
          .filter((host) => targetIds.has(host.id))
          .map((host) => sampleHost(host, fresh)),
      );
    },
    [hosts, sampleHost],
  );

  useEffect(() => {
    const poller = createTelemetryPoller({
      intervalMs: pollMs,
      poll: () => sampleResources(false),
    });
    return () => poller.dispose();
  }, [pollMs, sampleResources]);

  const handleProbe = useCallback(
    async (host: Host): Promise<void> => {
      if (!isHostActionable(host)) return;
      if (probeControllersRef.current.has(host.id)) return;
      const controller = new AbortController();
      probeControllersRef.current.set(host.id, controller);
      const timeout = window.setTimeout(
        () => controller.abort('timeout'),
        HOST_PROBE_TIMEOUT_MS,
      );
      probeTimersRef.current.set(host.id, timeout);
      setProbeJobs((current) => ({
        ...current,
        [host.id]: startJob(current[host.id] ?? idleJob()),
      }));
      setToggleErrorByHost((current) => {
        if (!(host.id in current)) return current;
        const next = { ...current };
        delete next[host.id];
        return next;
      });
      try {
        const result = await api.probeHost(host.id, { signal: controller.signal });
        if (probeControllersRef.current.get(host.id) !== controller) return;
        setProbes((current) => ({ ...current, [host.id]: result }));
        const phase = probeResultJobPhase(result);
        const now = Date.now();
        if (phase === 'success') {
          setProbeJobs((current) => ({
            ...current,
            [host.id]: finishJob(current[host.id], now),
          }));
        } else if (phase === 'disabled') {
          setProbeJobs((current) => ({
            ...current,
            [host.id]: disabledJob(current[host.id], now),
          }));
        } else {
          setProbeJobs((current) => {
            const previous = current[host.id] ?? idleJob();
            const summary = probeSummary(result, t);
            const message =
              phase === 'timeout'
                ? t('shell.nodes.hosts.probeTimedOut')
                : [summary?.label, summary?.detail].filter(Boolean).join(' · ') ||
                  localizeHostError(result.detail, t) ||
                  t('shell.nodes.hosts.probeFailed');
            return {
              ...current,
              [host.id]: failJob(previous, phase, message, now),
            };
          });
        }
        void loadProviderAuth();
      } catch (cause) {
        if (probeControllersRef.current.get(host.id) !== controller) return;
        const phase = jobPhaseForFailure(cause, controller.signal);
        setProbeJobs((current) => {
          const previous = current[host.id] ?? idleJob();
          if (phase === 'skipped') {
            return { ...current, [host.id]: skipJob(previous) };
          }
          if (phase === 'disabled') {
            return { ...current, [host.id]: disabledJob(previous) };
          }
          const message =
            phase === 'timeout'
              ? t('shell.nodes.hosts.probeTimedOut')
              : localizeHostError(
                  messageOf(cause, t('settings.hosts.probeFailed')),
                  t,
                );
          return { ...current, [host.id]: failJob(previous, phase, message) };
        });
      } finally {
        window.clearTimeout(timeout);
        if (probeControllersRef.current.get(host.id) === controller) {
          probeControllersRef.current.delete(host.id);
        }
        probeTimersRef.current.delete(host.id);
      }
    },
    [loadProviderAuth, t],
  );

  const cancelTelemetry = (host: Host, markSkipped: boolean) => {
    skippedTelemetryRef.current.add(host.id);
    const controller = telemetryControllersRef.current.get(host.id);
    const timer = telemetryTimersRef.current.get(host.id);
    telemetryControllersRef.current.delete(host.id);
    telemetryTimersRef.current.delete(host.id);
    if (timer !== undefined) window.clearTimeout(timer);
    controller?.abort('skipped');
    if (markSkipped) {
      setTelemetryJobs((current) => ({
        ...current,
        [host.id]: skipJob(current[host.id]),
      }));
    }
  };

  const cancelProbe = (host: Host) => {
    const controller = probeControllersRef.current.get(host.id);
    const timer = probeTimersRef.current.get(host.id);
    probeControllersRef.current.delete(host.id);
    probeTimersRef.current.delete(host.id);
    if (timer !== undefined) window.clearTimeout(timer);
    controller?.abort('skipped');
    setProbeJobs((current) => ({
      ...current,
      [host.id]: skipJob(current[host.id]),
    }));
  };

  const cancelCliProvider = (host: Host, provider: ProviderId) => {
    const key = `${host.id}:${provider}`;
    const controller = cliControllersRef.current.get(key);
    const timer = cliTimersRef.current.get(key);
    cliControllersRef.current.delete(key);
    cliTimersRef.current.delete(key);
    if (timer !== undefined) window.clearTimeout(timer);
    controller?.abort('skipped');
    setCliProviderJobs((current) => ({
      ...current,
      [host.id]: {
        ...current[host.id],
        [provider]: skipJob(current[host.id]?.[provider]),
      },
    }));
  };

  const handleToggleHost = async (host: Host) => {
    if (toggleBusyByHost[host.id]) return;
    setToggleBusyByHost((current) => ({ ...current, [host.id]: true }));
    setToggleErrorByHost((current) => {
      if (!(host.id in current)) return current;
      const next = { ...current };
      delete next[host.id];
      return next;
    });
    try {
      await onSetHostEnabled(host, host.enabled === false);
    } catch (cause) {
      setToggleErrorByHost((current) => ({
        ...current,
        [host.id]: localizeHostError(
          messageOf(cause, t('settings.hosts.probeFailed')),
          t,
        ),
      }));
    } finally {
      setToggleBusyByHost((current) => ({ ...current, [host.id]: false }));
    }
  };

  return (
    <div className="activity-canvas-stack">
      <section
        className="canvas-card nodes-hosts-section"
        aria-label={t('shell.nodes.section.hosts')}
      >
        <header className="canvas-card__head">
          <div className="canvas-card__title-group">
            <Server size={14} aria-hidden="true" />
            <h2 className="canvas-card__title">
              {t('shell.nodes.section.hosts')}
            </h2>
            <span className="canvas-chip">
              {environmentSummaryLabel(counts, t)}
            </span>
          </div>
          <div className="canvas-card__actions">
            <TelemetryIntervalBar
              prefs={telemetryPrefs}
              onChangeInterval={setIntervalSec}
              onTogglePaused={togglePaused}
              onToggleMetric={toggleMetric}
              onSampleNow={() => sampleResources(true)}
              sampling={telemetryBusy}
            />
            <button
              type="button"
              className="button button--small button--ghost"
              onClick={onImportSshConfig}
            >
              <FileDown size={12} aria-hidden="true" />
              <span>{t('common.action.importSshConfig')}</span>
            </button>
            <button
              type="button"
              className="button button--small button--accent"
              onClick={onAddHost}
            >
              <Plus size={12} aria-hidden="true" />
              <span>{t('common.action.addHostShort')}</span>
            </button>
          </div>
        </header>

        {hosts.length === 0 ? (
          <p className="canvas-note">{t('shell.nodes.hosts.empty')}</p>
        ) : (
          <div className="nodes-host-grid">
            {hosts.map((host) => {
              const providerStates = cliProviderJobs[host.id];
              const hostCliBusy = Object.values(providerStates ?? {}).some(isLoading);
              const hostTelemetryJob = telemetryJobs[host.id];
              return (
                <HostResourceCard
                  key={host.id}
                  host={host}
                  sample={telemetry[host.id] ?? null}
                  probe={probes[host.id] ?? null}
                  cliGroup={cliGroupsByHost[host.id] ?? null}
                  sampling={hostTelemetryJob?.phase === 'loading'}
                  telemetryGraceMs={graceMs}
                  paused={telemetryPrefs.paused}
                  metrics={telemetryPrefs.metrics}
                  telemetryState={hostTelemetryJob}
                  probeState={probeJobs[host.id]}
                  cliState={cliMatrixJob}
                  cliProviderStates={providerStates}
                  probeBusy={isLoading(probeJobs[host.id])}
                  cliBusy={hostCliBusy}
                  toggleBusy={Boolean(toggleBusyByHost[host.id])}
                  toggleError={toggleErrorByHost[host.id] ?? null}
                  onProbe={(target) => void handleProbe(target)}
                  onRetryProbe={(target) => void handleProbe(target)}
                  onSkipProbe={cancelProbe}
                  onRefreshCli={(target) => void refreshHostCli(target)}
                  onRetryCliProvider={(target, provider) =>
                    void probeCliProvider(target, provider, cliGroupsByHost[target.id] ?? null)
                  }
                  onSkipCliProvider={cancelCliProvider}
                  onRetryCliLoad={() => void loadProviderAuth()}
                  onToggleHost={(target) => void handleToggleHost(target)}
                  onEditHost={onEditHost}
                  onOpenHostTerminal={onOpenHostTerminal}
                  onRetryTelemetry={(target) => {
                    skippedTelemetryRef.current.delete(target.id);
                    void sampleHost(target, true);
                  }}
                  onSkipTelemetry={(target) => cancelTelemetry(target, true)}
                />
              );
            })}
          </div>
        )}
      </section>

      <NodesPairingSection
        user={user}
        hosts={hosts}
        onOpenSettings={onOpenSettings}
      />

      <NodesWebServicesCard
        hosts={hosts}
        services={services}
        onOpenServiceTab={onOpenServiceTab}
        onOpenServices={onOpenServices}
      />

      <details className="canvas-card nodes-disclosure" data-testid="nodes-profiles-disclosure">
        <summary className="nodes-disclosure__summary">
          <span>{t('wp11.profiles.title')}</span>
          <span className="canvas-chip">
            {t('wp11.profiles.count', { count: profiles.length })}
          </span>
        </summary>
        <div className="nodes-disclosure__body">
          <NodesProfilesSection
            hosts={hosts}
            onProfilesChange={setProfiles}
          />
        </div>
      </details>

      <NodesSecretBundlesSection
        user={user}
        hosts={hosts}
        profiles={profiles}
      />
    </div>
  );
}
