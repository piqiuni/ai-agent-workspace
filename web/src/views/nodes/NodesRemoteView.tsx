import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  FileDown,
  Globe,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Terminal,
} from 'lucide-react';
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
  effectiveHostStatus,
  effectiveTelemetryStatus,
  environmentDetailedCounts,
  environmentSummaryLabel,
  hostStatusLabel,
  hostTrouble,
  probeSummary,
  telemetryStatusLabel,
  telemetryTargets,
} from '../../lib/environmentsSummary';
import { formatBytes, formatRelative } from '../../lib/format';
import { formatProviderRefreshFeedback, localizeHostError } from '../../lib/hostErrorLocale';
import { PROVIDER_AUTH_LABELS, providerAuthBadge, providerAuthTargets } from '../../lib/providerAuth';
import { Spinner, StatusDot } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';
import '../../i18n/wp11SyncCatalogs';
import { NodesPairingSection } from './NodesPairingSection';
import { NodesProfilesSection } from './NodesProfilesSection';
import { NodesSecretBundlesSection } from './NodesSecretBundlesSection';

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
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

function meterToneClass(percent: number): string {
  if (percent >= 88) return 'nodes-metric__fill nodes-metric__fill--danger';
  if (percent >= 72) return 'nodes-metric__fill nodes-metric__fill--warn';
  return 'nodes-metric__fill';
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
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
}: NodesRemoteViewProps) {
  const { t } = useT();
  const [telemetry, setTelemetry] = useState<Record<string, HostTelemetry | null>>({});
  const [sampling, setSampling] = useState(false);
  const [probes, setProbes] = useState<Record<string, ProbeResult | null>>({});
  const [probeBusyId, setProbeBusyId] = useState<string | null>(null);
  const [cliGroupsByHost, setCliGroupsByHost] = useState<Record<string, HostProviderAuthGroup>>({});
  const [cliBusyHostId, setCliBusyHostId] = useState<string | null>(null);
  const [cliFeedback, setCliFeedback] = useState('');
  const [toggleBusyId, setToggleBusyId] = useState<string | null>(null);
  const [hostError, setHostError] = useState('');
  const [profiles, setProfiles] = useState<ProfileV1[]>([]);

  const counts = useMemo(
    () => environmentDetailedCounts(hosts, telemetry),
    [hosts, telemetry],
  );
  const hostNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const host of hosts) map.set(host.id, host.name);
    return map;
  }, [hosts]);

  const loadProviderAuth = useCallback(async () => {
    try {
      const matrix = await api.hostProviderAuth();
      const next: Record<string, HostProviderAuthGroup> = {};
      for (const group of matrix.groups) next[group.hostId] = group;
      setCliGroupsByHost(next);
    } catch {
      /* passive read is best-effort */
    }
  }, []);

  const sampleResources = useCallback(async () => {
    const targets = telemetryTargets(hosts);
    if (targets.length === 0) return;
    setSampling(true);
    try {
      for (const batch of batchItems(targets, 3)) {
        const results = await Promise.all(
          batch.map(async (hostId) => {
            try {
              const response = await api.hostTelemetry(hostId);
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
  }, [hosts]);

  useEffect(() => {
    void sampleResources();
    void loadProviderAuth();
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void sampleResources();
    }, 12_000);
    return () => window.clearInterval(timer);
  }, [hosts.length, sampleResources, loadProviderAuth]);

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
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={sampling}
              onClick={() => void sampleResources()}
            >
              {sampling ? (
                <Spinner size={12} />
              ) : (
                <RefreshCw size={12} aria-hidden="true" />
              )}
              <span>{t('shell.nodes.refreshTelemetry')}</span>
            </button>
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
            {hosts.map((host) => {
              const enabled = host.enabled !== false;
              const sample = telemetry[host.id] ?? null;
              const hostStatus = effectiveHostStatus(host, sample);
              const telemetryStatus = effectiveTelemetryStatus(sample);
              const probe = probeSummary(probes[host.id] ?? null, t);
              const trouble = hostTrouble(host, t, sample);
              const cliGroup = cliGroupsByHost[host.id] ?? null;
              const cliRefreshing = cliBusyHostId === host.id;
              const cpuPercent =
                sample?.cpuPercent != null ? clampPercent(sample.cpuPercent) : null;
              const gpu =
                sample?.gpu && sample.gpu.source !== 'unavailable'
                  ? sample.gpu
                  : null;
              const gpuPercent =
                gpu?.percent != null ? clampPercent(gpu.percent) : null;
              const gpuMemoryPercent =
                gpu &&
                gpu.memoryUsedBytes != null &&
                gpu.memoryTotalBytes != null &&
                gpu.memoryTotalBytes > 0
                  ? clampPercent(
                      (gpu.memoryUsedBytes / gpu.memoryTotalBytes) * 100,
                    )
                  : null;
              const gpuBarPercent = gpuPercent ?? gpuMemoryPercent;
              const gpuMemoryLabel =
                gpu?.memoryUsedBytes != null && gpu?.memoryTotalBytes != null
                  ? `${formatBytes(gpu.memoryUsedBytes)} / ${formatBytes(
                      gpu.memoryTotalBytes,
                    )}`
                  : gpu?.memoryTotalBytes != null
                    ? formatBytes(gpu.memoryTotalBytes)
                    : null;
              const gpuValue = !gpu
                ? t('shell.nodes.hosts.gpuUnavailable')
                : gpuPercent !== null
                  ? `${gpuPercent}%`
                  : gpuMemoryLabel ?? t('shell.nodes.hosts.gpuDetected');
              const gpuDetail = !gpu
                ? t('shell.nodes.hosts.noMetric')
                : gpuPercent !== null && gpuMemoryLabel
                  ? `${gpu.name} · ${gpuMemoryLabel}`
                  : gpu.name;
              const memPercent = sample?.memory
                ? clampPercent(sample.memory.percent)
                : null;
              const diskPercent = sample?.disk
                ? clampPercent(sample.disk.percent)
                : null;

              return (
                <article
                  key={host.id}
                  className={`nodes-host-card${
                    enabled ? '' : ' nodes-host-card--disabled'
                  }`}
                >
                  <div className="nodes-host-card__header">
                    <div className="nodes-host-card__head">
                      <StatusDot
                        status={hostStatus}
                        label=""
                        ariaLabel={hostStatusLabel(hostStatus, t)}
                      />
                      <span
                        className="nodes-host-card__name"
                        data-nodes-host-name={host.id}
                        title={host.name}
                      >
                        {host.name}
                      </span>
                      <span className="canvas-chip nodes-host-card__kind">
                        {host.kind}
                      </span>
                    </div>
                    <div className="nodes-host-card__status-row">
                      <span
                        className={`canvas-chip nodes-host-card__status-badge${
                          hostStatus === 'online'
                            ? ' canvas-chip--ok'
                            : hostStatus === 'degraded' || !enabled
                              ? ' canvas-chip--warn'
                              : ''
                        }`}
                        data-nodes-host-status={host.id}
                        title={hostStatusLabel(hostStatus, t)}
                      >
                        {hostStatusLabel(hostStatus, t)}
                      </span>
                    </div>
                  </div>

                  <div className="nodes-metrics-grid">
                    <div className="nodes-metric">
                      <div className="nodes-metric__head">
                        <span className="nodes-metric__label">
                          {t('shell.nodes.hosts.metricCpu')}
                        </span>
                        <span className="nodes-metric__value">
                          {cpuPercent === null
                            ? t('shell.nodes.hosts.noMetric')
                            : `${cpuPercent}%`}
                        </span>
                      </div>
                      <div className="nodes-metric__bar">
                        {cpuPercent !== null ? (
                          <div
                            className={meterToneClass(cpuPercent)}
                            style={{ width: `${cpuPercent}%` }}
                          />
                        ) : null}
                      </div>
                      <span className="nodes-metric__detail">
                        {sample?.cpuCount
                          ? t('shell.nodes.hosts.cores', { count: sample.cpuCount })
                          : sample?.load1 != null
                            ? t('shell.nodes.hosts.load', {
                                value: sample.load1.toFixed(2),
                              })
                            : t('shell.nodes.hosts.noMetric')}
                      </span>
                    </div>

                    <div className="nodes-metric">
                      <div className="nodes-metric__head">
                        <span className="nodes-metric__label">
                          {t('shell.nodes.hosts.metricGpu')}
                        </span>
                        <span className="nodes-metric__value">{gpuValue}</span>
                      </div>
                      <div className="nodes-metric__bar">
                        {gpuBarPercent !== null ? (
                          <div
                            className={meterToneClass(gpuBarPercent)}
                            style={{ width: `${gpuBarPercent}%` }}
                          />
                        ) : null}
                      </div>
                      <span
                        className="nodes-metric__detail"
                        title={gpu ? gpuDetail : undefined}
                      >
                        {gpuDetail}
                      </span>
                    </div>

                    <div className="nodes-metric">
                      <div className="nodes-metric__head">
                        <span className="nodes-metric__label">
                          {t('shell.nodes.hosts.metricMemory')}
                        </span>
                        <span className="nodes-metric__value">
                          {memPercent === null
                            ? t('shell.nodes.hosts.noMetric')
                            : `${memPercent}%`}
                        </span>
                      </div>
                      <div className="nodes-metric__bar">
                        {memPercent !== null ? (
                          <div
                            className={meterToneClass(memPercent)}
                            style={{ width: `${memPercent}%` }}
                          />
                        ) : null}
                      </div>
                      <span className="nodes-metric__detail">
                        {sample?.memory
                          ? `${formatBytes(sample.memory.usedBytes)} / ${formatBytes(
                              sample.memory.totalBytes,
                            )}`
                          : t('shell.nodes.hosts.noMetric')}
                      </span>
                    </div>

                    <div className="nodes-metric">
                      <div className="nodes-metric__head">
                        <span className="nodes-metric__label">
                          {t('shell.nodes.hosts.metricDisk')}
                        </span>
                        <span className="nodes-metric__value">
                          {diskPercent === null
                            ? t('shell.nodes.hosts.noMetric')
                            : `${diskPercent}%`}
                        </span>
                      </div>
                      <div className="nodes-metric__bar">
                        {diskPercent !== null ? (
                          <div
                            className={meterToneClass(diskPercent)}
                            style={{ width: `${diskPercent}%` }}
                          />
                        ) : null}
                      </div>
                      <span className="nodes-metric__detail">
                        {sample?.disk
                          ? `${formatBytes(sample.disk.usedBytes)} / ${formatBytes(
                              sample.disk.totalBytes,
                            )}`
                          : t('shell.nodes.hosts.noMetric')}
                      </span>
                    </div>
                  </div>

                  <div className="nodes-host-card__meta">
                    {telemetryStatus ? (
                      <span
                        className={`canvas-chip${
                          telemetryStatus === 'fresh'
                            ? ' canvas-chip--ok'
                            : telemetryStatus === 'error' ||
                                telemetryStatus === 'offline'
                              ? ' canvas-chip--danger'
                              : ' canvas-chip--warn'
                        }`}
                      >
                        {telemetryStatusLabel(telemetryStatus, t)}
                      </span>
                    ) : (
                      <span className="canvas-note">
                        {sampling
                          ? t('shell.nodes.hosts.telemetrySampling')
                          : t('shell.nodes.hosts.telemetryNotSampled')}
                      </span>
                    )}
                    {sample?.sampledAt ? (
                      <span className="canvas-note">
                        {t('common.label.sampledAt', {
                          value: formatRelative(sample.sampledAt),
                        })}
                      </span>
                    ) : null}
                    {probe ? (
                      <span
                        className={`canvas-chip${
                          probe.tone === 'ok'
                            ? ' canvas-chip--ok'
                            : probe.tone === 'bad'
                              ? ' canvas-chip--danger'
                              : ' canvas-chip--warn'
                        }`}
                        title={probe.detail}
                      >
                        {probe.label}
                      </span>
                    ) : null}
                    {trouble && hostStatus !== 'degraded' ? (
                      <span
                        className="canvas-chip canvas-chip--warn"
                        title={trouble.detail}
                      >
                        {trouble.label}
                      </span>
                    ) : null}
                  </div>
                  {trouble?.detail ? (
                    <p className="canvas-note nodes-host-card__hint">
                      {trouble.detail}
                    </p>
                  ) : null}
                  {cliGroup ? (
                    <div className="nodes-host-card__meta nodes-host-card__clis">
                      <span className="canvas-note">
                        {t('shell.nodes.hosts.cliSection')}
                      </span>
                      {cliGroup.providers.map((row) => {
                        const badge = providerAuthBadge(row);
                        return (
                          <span
                            key={row.provider}
                            className={`canvas-chip${
                              badge.tone === 'ok'
                                ? ' canvas-chip--ok'
                                : badge.tone === 'error'
                                  ? ' canvas-chip--danger'
                                  : badge.tone === 'warn'
                                    ? ' canvas-chip--warn'
                                    : ''
                            }`}
                            title={
                              row.cachedAt
                                ? `${t(badge.detailKey)} (${t('settings.providerAuth.checkedAt', { value: formatRelative(row.cachedAt) })})`
                                : t(badge.detailKey)
                            }
                          >
                            {PROVIDER_AUTH_LABELS[row.provider]}: {t(badge.labelKey)}
                          </span>
                        );
                      })}
                    </div>
                  ) : null}

                  <div className="nodes-host-card__foot">
                    <div className="canvas-row__actions">
                      <button
                        type="button"
                        className="button button--small button--ghost"
                        disabled={!enabled || probeBusyId === host.id}
                        onClick={() => void handleProbe(host)}
                      >
                        {probeBusyId === host.id ? (
                          <Spinner size={11} />
                        ) : (
                          <RefreshCw size={11} aria-hidden="true" />
                        )}
                        <span>
                          {probeBusyId === host.id
                            ? t('shell.nodes.hosts.probing')
                            : t('shell.nodes.hosts.probe')}
                        </span>
                      </button>
                      {enabled && cliGroup ? (
                        <button
                          type="button"
                          className="button button--small button--ghost"
                          disabled={cliBusyHostId !== null}
                          data-nodes-refresh-cli={host.id}
                          onClick={() => void handleRefreshCli(host)}
                        >
                          {cliRefreshing ? (
                            <Spinner size={11} />
                          ) : (
                            <RefreshCw size={11} aria-hidden="true" />
                          )}
                          <span>
                            {cliRefreshing
                              ? t('shell.nodes.hosts.refreshingCli')
                              : t('shell.nodes.hosts.refreshCli')}
                          </span>
                        </button>
                      ) : null}
                    </div>

                    <div className="canvas-row__actions">
                      {enabled &&
                      (hostStatus === 'online' || hostStatus === 'degraded') &&
                      onOpenHostTerminal ? (
                        <button
                          type="button"
                          className="button button--small button--accent"
                          title={t('shell.nodes.hosts.openTerminalTitle')}
                          data-host-open-terminal={host.id}
                          onClick={() => onOpenHostTerminal(host)}
                        >
                          <Terminal size={11} aria-hidden="true" />
                          <span>{t('shell.nodes.hosts.openTerminal')}</span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="button button--small button--ghost"
                        disabled={toggleBusyId === host.id}
                        onClick={() => void handleToggleHost(host)}
                      >
                        {enabled
                          ? t('common.action.disableHost')
                          : t('common.action.enableHost')}
                      </button>
                      <button
                        type="button"
                        className="button button--small"
                        onClick={() => onEditHost(host)}
                      >
                        <Pencil size={11} aria-hidden="true" />
                        <span>{t('shell.nodes.hosts.edit')}</span>
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <div className="activity-canvas-grid activity-canvas-grid--two">
        <NodesPairingSection
          user={user}
          hosts={hosts}
          onOpenSettings={onOpenSettings}
        />

        <section
          className="canvas-card"
          aria-label={t('shell.nodes.section.services')}
        >
          <header className="canvas-card__head">
            <div className="canvas-card__title-group">
              <Globe size={14} aria-hidden="true" />
              <h2 className="canvas-card__title">
                {t('shell.nodes.section.services')}
              </h2>
            </div>
            <div className="canvas-card__actions">
              <span className="canvas-chip">
                {t('shell.nodes.services.count', { count: services.length })}
              </span>
              <button
                type="button"
                className="button button--small"
                onClick={onOpenServices}
              >
                <Plus size={12} aria-hidden="true" />
                <span>{t('shell.nodes.services.manage')}</span>
              </button>
            </div>
          </header>

          <p className="canvas-note" data-testid="nodes-web-services-intro">
            {t('shell.nodes.services.intro')}
          </p>

          {services.length === 0 ? (
            <p className="canvas-note">{t('shell.nodes.services.empty')}</p>
          ) : (
            <div className="canvas-list">
              {services.map((service) => (
                <article className="canvas-row" key={service.id}>
                  <div className="canvas-row__main">
                    <div className="canvas-row__head">
                      <span className="canvas-row__title">{service.label}</span>
                      <code className="canvas-code">:{service.port}</code>
                    </div>
                    <p className="canvas-row__meta">
                      {hostNameById.get(service.hostId) ?? service.hostId} ·{' '}
                      {service.publicUrl ?? service.url}
                    </p>
                  </div>
                  <div className="canvas-row__actions">
                    <button
                      type="button"
                      className="button button--small"
                      onClick={() => onOpenServiceTab(service)}
                    >
                      <Globe size={12} aria-hidden="true" />
                      <span>{t('shell.nodes.services.openTab')}</span>
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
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
