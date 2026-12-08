import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileDown, Plus, Server } from 'lucide-react';
import {
  api,
  ApiError,
  type Host,
  type HostProviderAuthGroup,
  type HostTelemetry,
  type ProbeResult,
  type ProfileV1,
  type ServiceInfo,
  type User,
} from '../../lib/api';
import {
  batchItems,
  environmentDetailedCounts,
  environmentSummaryLabel,
  telemetryTargets,
} from '../../lib/environmentsSummary';
import { formatProviderRefreshFeedback, localizeHostError } from '../../lib/hostErrorLocale';
import { providerAuthTargets } from '../../lib/providerAuth';
import {
  telemetryGraceMs,
  telemetryPollingIntervalMs,
  telemetryRequestTtlMs,
  useTelemetryPrefs,
} from '../../lib/telemetryPrefs';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';
import '../../i18n/wp11SyncCatalogs';
import { HostResourceCard } from './HostResourceCard';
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

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

/**
 * Full-canvas Nodes & Remote dashboard (Activity Bar domain ③).
 * Combines multi-host CPU/GPU/Memory/Disk telemetry cards, Host management,
 * mobile/PWA device pairing & grants, and exposed web services.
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
  const [sampling, setSampling] = useState(false);
  const [probes, setProbes] = useState<Record<string, ProbeResult | null>>({});
  const [probeBusyId, setProbeBusyId] = useState<string | null>(null);
  const [cliGroupsByHost, setCliGroupsByHost] = useState<Record<string, HostProviderAuthGroup>>({});
  const [cliBusyHostId, setCliBusyHostId] = useState<string | null>(null);
  const [cliFeedback, setCliFeedback] = useState('');
  const [toggleBusyId, setToggleBusyId] = useState<string | null>(null);
  const [hostError, setHostError] = useState('');
  const [profiles, setProfiles] = useState<ProfileV1[]>([]);
  const { prefs: telemetryPrefs, setIntervalSec, togglePaused, toggleMetric } = useTelemetryPrefs();
  const autoRefreshedSshRef = useRef(new Set<string>());
  const requestTtlMs = telemetryRequestTtlMs(telemetryPrefs);
  const pollMs = telemetryPollingIntervalMs(telemetryPrefs);
  const graceMs = telemetryGraceMs(telemetryPrefs);

  const counts = useMemo(
    () => environmentDetailedCounts(hosts, telemetry),
    [hosts, telemetry],
  );

  const loadProviderAuth = useCallback(async () => {
    try {
      const matrix = await api.hostProviderAuth();
      const next: Record<string, HostProviderAuthGroup> = {};
      for (const group of matrix.groups) next[group.hostId] = group;
      setCliGroupsByHost(next);

      const staleSshIds = matrix.groups
        .filter((group) => {
          if (group.kind !== 'ssh' || autoRefreshedSshRef.current.has(group.hostId)) return false;
          const host = hosts.find((entry) => entry.id === group.hostId);
          if (!host || host.enabled === false) return false;
          return group.providers.some(
            (provider) =>
              provider.stale ||
              provider.availability === 'missing' ||
              provider.availability === 'unsupported',
          );
        })
        .map((group) => group.hostId);
      if (staleSshIds.length > 0) {
        for (const id of staleSshIds) autoRefreshedSshRef.current.add(id);
        const targets = providerAuthTargets(matrix, staleSshIds);
        if (targets.length > 0) {
          await api.refreshHostProviderAuth(targets).catch(() => undefined);
          const updated = await api.hostProviderAuth().catch(() => null);
          if (updated) {
            const updatedMap: Record<string, HostProviderAuthGroup> = {};
            for (const group of updated.groups) updatedMap[group.hostId] = group;
            setCliGroupsByHost(updatedMap);
          }
        }
      }
    } catch {
      /* passive read is best-effort */
    }
  }, [hosts]);

  const sampleResources = useCallback(
    async (fresh = false) => {
      const targets = telemetryTargets(hosts);
      if (targets.length === 0) return;
      setSampling(true);
      try {
        for (const batch of batchItems(targets, 3)) {
          const results = await Promise.all(
            batch.map(async (hostId) => {
              try {
                const response = await api.hostTelemetry(hostId, {
                  fresh,
                  ttlMs: requestTtlMs,
                });
                return [hostId, response.telemetry] as const;
              } catch {
                return [hostId, null] as const;
              }
            }),
          );
          setTelemetry((current) => {
            const next = { ...current };
            for (const [hostId, sample] of results) next[hostId] = sample;
            return next;
          });
        }
      } finally {
        setSampling(false);
      }
    },
    [hosts, requestTtlMs],
  );

  useEffect(() => {
    void loadProviderAuth();
  }, [loadProviderAuth]);

  useEffect(() => {
    void sampleResources(false);
    if (pollMs === null) return undefined;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void sampleResources(false);
    }, pollMs);
    return () => window.clearInterval(timer);
  }, [hosts.length, pollMs, sampleResources]);

  const handleRefreshCli = async (host: Host) => {
    if (cliBusyHostId) return;
    const group = cliGroupsByHost[host.id];
    const matrix = group ? { generatedAt: Date.now(), groups: [group] } : null;
    const targets = providerAuthTargets(matrix, [host.id]);
    if (targets.length === 0) return;
    setCliBusyHostId(host.id);
    setHostError('');
    setCliFeedback('');
    try {
      await api.refreshHostProviderAuth(targets);
      const refreshed = await api.hostProviderAuth();
      const next: Record<string, HostProviderAuthGroup> = {};
      for (const entry of refreshed.groups) next[entry.hostId] = entry;
      setCliGroupsByHost(next);
      setCliFeedback(formatProviderRefreshFeedback(refreshed.groups, [host.id], t));
    } catch (cause) {
      setHostError(
        localizeHostError(
          messageOf(cause, t('settings.error.refreshProviderAuth')),
          t,
        ),
      );
    } finally {
      setCliBusyHostId(null);
    }
  };

  const handleProbe = async (host: Host) => {
    if (probeBusyId) return;
    setProbeBusyId(host.id);
    setHostError('');
    try {
      const result = await api.probeHost(host.id);
      setProbes((current) => ({ ...current, [host.id]: result }));
      if (result.ok) void loadProviderAuth();
      const sampled = await api.hostTelemetry(host.id).catch(() => null);
      if (sampled) {
        setTelemetry((current) => ({ ...current, [host.id]: sampled.telemetry }));
      }
    } catch (cause) {
      setHostError(localizeHostError(messageOf(cause, t('settings.hosts.probeFailed')), t));
    } finally {
      setProbeBusyId(null);
    }
  };

  const handleToggleHost = async (host: Host) => {
    if (toggleBusyId) return;
    setToggleBusyId(host.id);
    setHostError('');
    try {
      await onSetHostEnabled(host, host.enabled === false);
    } catch (cause) {
      setHostError(localizeHostError(messageOf(cause, t('settings.hosts.probeFailed')), t));
    } finally {
      setToggleBusyId(null);
    }
  };

  return (
    <div className="activity-canvas-stack">
      <section
        className="canvas-card"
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
              onSampleNow={() => void sampleResources(true)}
              sampling={sampling}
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

        {hostError ? <div className="field-error">{hostError}</div> : null}
        {cliFeedback ? (
          <div
            className="provider-auth-feedback"
            role="status"
            data-testid="nodes-cli-feedback"
          >
            {cliFeedback}
          </div>
        ) : null}

        {hosts.length === 0 ? (
          <p className="canvas-note">{t('shell.nodes.hosts.empty')}</p>
        ) : (
          <div className="nodes-host-grid">
            {hosts.map((host) => (
              <HostResourceCard
                key={host.id}
                host={host}
                sample={telemetry[host.id] ?? null}
                probe={probes[host.id] ?? null}
                cliGroup={cliGroupsByHost[host.id] ?? null}
                sampling={sampling}
                telemetryGraceMs={graceMs}
                paused={telemetryPrefs.paused}
                metrics={telemetryPrefs.metrics}
                probeBusy={probeBusyId === host.id}
                cliBusy={cliBusyHostId === host.id}
                anyCliBusy={cliBusyHostId !== null}
                toggleBusy={toggleBusyId === host.id}
                onProbe={(target) => void handleProbe(target)}
                onRefreshCli={(target) => void handleRefreshCli(target)}
                onToggleHost={(target) => void handleToggleHost(target)}
                onEditHost={onEditHost}
                onOpenHostTerminal={onOpenHostTerminal}
              />
            ))}
          </div>
        )}
      </section>

      <div className="activity-canvas-grid activity-canvas-grid--two">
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
      </div>
      <NodesProfilesSection
        hosts={hosts}
        onProfilesChange={setProfiles}
      />

      <NodesSecretBundlesSection
        user={user}
        hosts={hosts}
        profiles={profiles}
      />
    </div>
  );
}
