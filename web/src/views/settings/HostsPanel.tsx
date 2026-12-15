import { useState } from 'react';
import {
  Bot,
  ChevronDown,
  ChevronRight,
  Copy,
  FileDown,
  Globe,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { IconButton, Spinner, StatusDot } from '../../components/ui';
import {
  effectiveHostStatus,
  effectiveTelemetryStatus,
  environmentSummaryLabel,
  formatLinkBandwidth,
  formatNetworkRate,
  formatTelemetryCpuSummary,
  formatTelemetryGpuCards,
  formatTelemetryGpuSummary,
  formatUptimeDuration,
  hostStatusLabel,
  hostTrouble,
  probeSummary,
  resourceMetrics,
  telemetryStatusLabel,
} from '../../lib/environmentsSummary';
import {
  detectHostAssistIssue,
  dispatchLaunchAssistSession,
} from '../../lib/agentAssistPrompts';
import { formatRelative } from '../../lib/format';
import { localizeHostError } from '../../lib/hostErrorLocale';
import {
  PROVIDER_AUTH_LABELS,
  providerAuthBadge,
  shouldShowProviderAuthStaleBadge,
} from '../../lib/providerAuth';
import type { Host } from '../../lib/api';
import { type SettingsPanelProps, shortVersion } from './view';
import { ClaudeModeSettingsCard } from './ClaudeModeSettingsCard';
import { TelemetryIntervalBar } from '../nodes/TelemetryIntervalBar';
import { telemetryGraceMs, useTelemetryPrefs } from '../../lib/telemetryPrefs';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

export function HostsPanel({ snapshot, actions }: SettingsPanelProps) {
  const { t } = useT();
  const [agentsExpanded, setAgentsExpanded] = useState(false);
  const { prefs: telemetryPrefs, setIntervalSec, togglePaused, toggleMetric } = useTelemetryPrefs();
  const telemetryGrace = telemetryGraceMs(telemetryPrefs);
  const showAgentsBody =
    agentsExpanded || snapshot.agents.length > 0 || Boolean(snapshot.agentToken);

  return (
    <>
      <section className="settings-section" data-settings-section="hosts">
        <div className="settings-section-head hosts-section-head">
          <div className="hosts-section-head__title">
            <Server size={13} aria-hidden="true" />
            <h3 className="settings-section-title">{t('settings.section.hosts')}</h3>
            <span className="settings-section-count hosts-section-count">
              {environmentSummaryLabel(snapshot.hostCounts, t)}
            </span>
          </div>
          <div className="hosts-section-head__actions">
            <TelemetryIntervalBar
              compact
              prefs={telemetryPrefs}
              onChangeInterval={setIntervalSec}
              onTogglePaused={togglePaused}
              onToggleMetric={toggleMetric}
            />
            <IconButton
              icon={RefreshCw}
              label={t('common.action.refreshResources')}
              disabled={snapshot.samplingResources}
              onClick={actions.sampleResources}
            />
            <button
              type="button"
              className="button button--small button--ghost settings-head-action"
              onClick={actions.onAddHost}
            >
              <Plus size={12} aria-hidden="true" />
              {t('common.action.addHostShort')}
            </button>
            <button
              type="button"
              className="button button--small button--ghost settings-head-action"
              onClick={actions.onImportSshConfig}
            >
              <FileDown size={12} aria-hidden="true" />
              {t('common.action.importSshConfig')}
            </button>
          </div>
        </div>
        {snapshot.displayHosts.length === 0 ? (
          <div className="settings-loading">{t('settings.hosts.empty')}</div>
        ) : (
          <div className="host-list hosts-card-list">
            {snapshot.displayHosts.map((current, index) => {
              const host: Host = snapshot.hosts[index] ?? current;
              const enabled = current.enabled !== false;
              const sample = snapshot.telemetry[host.id];
              const metrics = resourceMetrics(sample ?? null, t);
              const memMetric = metrics.find((m) => m.key === 'memory') ?? null;
              const diskMetric = metrics.find((m) => m.key === 'disk') ?? null;
              const cpuSummary = telemetryPrefs.metrics.cpu
                ? formatTelemetryCpuSummary(sample ?? null, t)
                : null;
              const gpuSummary = sample ? formatTelemetryGpuSummary(sample, t) : null;
              const gpuCards = telemetryPrefs.metrics.gpuPerCard
                ? formatTelemetryGpuCards(sample ?? null, t, {
                    includeThermals: telemetryPrefs.metrics.gpuTempPower,
                  })
                : [];
              const netSample =
                (telemetryPrefs.metrics.networkTraffic || telemetryPrefs.metrics.networkBandwidth)
                  ? sample?.network ?? null
                  : null;
              const netBw = telemetryPrefs.metrics.networkBandwidth
                ? formatLinkBandwidth(netSample?.linkSpeedMbps)
                : null;
              const netText = netSample
                ? telemetryPrefs.metrics.networkTraffic &&
                  (netSample.rxBytesPerSec !== null || netSample.txBytesPerSec !== null)
                  ? t('shell.nodes.hosts.netRxTx', {
                      rx: formatNetworkRate(netSample.rxBytesPerSec),
                      tx: formatNetworkRate(netSample.txBytesPerSec),
                    })
                  : netBw
                : null;
              const telemetryStatus = effectiveTelemetryStatus(
                sample,
                Date.now(),
                telemetryGrace,
              );
              const hostStatus = effectiveHostStatus(current, sample ?? null);
              const probe = probeSummary(snapshot.probes[host.id] ?? null, t);
              const trouble = hostTrouble(current, t, sample ?? null);
              const localizedTelemetryError = sample?.error
                ? localizeHostError(sample.error, t)
                : '';
              const cliGroup =
                snapshot.providerAuth?.groups.find((g) => g.hostId === host.id) ?? null;
              const assistIssue = detectHostAssistIssue({
                host: current,
                hostStatus,
                probe: snapshot.probes[host.id] ?? null,
                cliGroup,
              });
              const statusTone =
                hostStatus === 'online'
                  ? ' chip--ok'
                  : hostStatus === 'degraded'
                    ? ' chip--warn'
                    : hostStatus === 'offline' || hostStatus === 'auth-required'
                      ? ' hosts-card__status--bad'
                      : '';
              const gpuLabel =
                gpuSummary?.state === 'available'
                  ? gpuSummary.fullName ?? gpuSummary.valueLabel
                  : gpuSummary?.valueLabel ?? '';
              const hasMetrics = Boolean(
                cpuSummary ||
                  (telemetryPrefs.metrics.memory && memMetric) ||
                  (telemetryPrefs.metrics.disk && diskMetric) ||
                  gpuSummary ||
                  netText ||
                  (telemetryPrefs.metrics.swapUptime && sample?.uptimeSec != null),
              );

              const showSwapUptime = telemetryPrefs.metrics.swapUptime && sample?.uptimeSec != null;
              const versionText = enabled
                ? shortVersion(current.serverVersion) ?? ''
                : t('settings.hosts.hiddenFromRail');

              return (
                <article
                  className={`host-item hosts-card${enabled ? '' : ' host-item--off hosts-card--off'}`}
                  data-settings-host-card={host.id}
                  key={host.id}
                >
                  <div className="hosts-card__top">
                    <div className="hosts-card__identity">
                      <StatusDot
                        status={hostStatus}
                        label=""
                        ariaLabel={hostStatusLabel(hostStatus, t)}
                      />
                      <span className="host-name hosts-card__name" title={current.name}>
                        {current.name}
                      </span>
                      <span className="chip hosts-card__kind">{current.kind}</span>
                      <span
                        className={`chip hosts-card__status${statusTone}`}
                        data-settings-host-status={host.id}
                      >
                        {hostStatusLabel(hostStatus, t)}
                      </span>
                      {versionText ? (
                        <span
                          className="hosts-card__version"
                          title={current.serverVersion ?? undefined}
                        >
                          {versionText}
                        </span>
                      ) : null}
                    </div>
                    <div className="hosts-card__actions">
                      {enabled ? (
                        <IconButton
                          icon={RefreshCw}
                          label={t('common.action.probeHost', { name: current.name })}
                          disabled={snapshot.probeBusyId !== null}
                          onClick={() => actions.probeHost(host, current)}
                        />
                      ) : null}
                      {assistIssue ? (
                        <button
                          type="button"
                          className="button button--small button--ghost host-assist-btn"
                          data-settings-host-assist={host.id}
                          onClick={() =>
                            dispatchLaunchAssistSession({
                              prompt: assistIssue.prompt,
                              hostName: assistIssue.hostName,
                              kind: assistIssue.kind,
                            })
                          }
                        >
                          <Sparkles size={12} aria-hidden="true" />
                          <span>{t('settings.hosts.aiAssistShort')}</span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className={`toggle${enabled ? ' is-on' : ''}`}
                        aria-pressed={enabled}
                        aria-label={
                          enabled
                            ? t('common.action.disableHostNamed', { name: current.name })
                            : t('common.action.enableHostNamed', { name: current.name })
                        }
                        title={
                          enabled ? t('common.action.disableHost') : t('common.action.enableHost')
                        }
                        disabled={snapshot.busy}
                        onClick={() => actions.toggleHost(host, current)}
                      >
                        <span className="toggle-knob" aria-hidden="true" />
                      </button>
                      <IconButton
                        icon={Pencil}
                        label={t('common.action.editHost', { name: current.name })}
                        onClick={() => actions.onEditHost(current)}
                      />
                    </div>
                  </div>

                  {enabled ? (
                    <div className="hosts-card__bottom">
                      <div className="hosts-card__hw-strip" data-settings-host-hw={host.id}>
                        {hasMetrics ? (
                          <>
                            {cpuSummary ? (
                              <span
                                className="hosts-card__hw-item hosts-card__hw-item--cpu"
                                title={cpuSummary.detail}
                              >
                                <span className="hosts-card__hw-label">
                                  {t('settings.hosts.metricCpu')}
                                </span>
                                <strong className="hosts-card__hw-val">
                                  {cpuSummary.percent}%
                                </strong>
                                <span className="hosts-card__hw-detail">
                                  {cpuSummary.detail}
                                </span>
                              </span>
                            ) : null}
                            {telemetryPrefs.metrics.memory && memMetric ? (
                              <span className="hosts-card__hw-item" title={memMetric.detail}>
                                <span className="hosts-card__hw-label">
                                  {memMetric.label}
                                </span>
                                <strong className="hosts-card__hw-val">
                                  {memMetric.percent}%
                                </strong>
                              </span>
                            ) : null}
                            {telemetryPrefs.metrics.disk && diskMetric ? (
                              <span className="hosts-card__hw-item" title={diskMetric.detail}>
                                <span className="hosts-card__hw-label">
                                  {diskMetric.label}
                                </span>
                                <strong className="hosts-card__hw-val">
                                  {diskMetric.percent}%
                                </strong>
                              </span>
                            ) : null}
                            {gpuCards.length > 0 ? (
                              gpuCards.map((card) => (
                                <span
                                  key={card.key}
                                  className="hosts-card__hw-item hosts-card__hw-item--gpu"
                                  title={card.detailLabel}
                                >
                                  <span className="hosts-card__hw-label">{card.title}</span>
                                  <span className="hosts-card__hw-gpu">
                                    {card.valueLabel} · {card.detailLabel}
                                    {card.thermalsLabel ? ` (${card.thermalsLabel})` : ''}
                                  </span>
                                </span>
                              ))
                            ) : gpuSummary ? (
                              <span
                                className={`hosts-card__hw-item hosts-card__hw-item--gpu${
                                  gpuSummary.state !== 'available' ? ' is-muted' : ''
                                }`}
                                title={gpuSummary.fullName ?? gpuSummary.valueLabel}
                              >
                                <span className="hosts-card__hw-label">
                                  {t('settings.hosts.metricGpu')}
                                </span>
                                <span className="hosts-card__hw-gpu">{gpuLabel}</span>
                              </span>
                            ) : null}
                            {netText ? (
                              <span
                                className="hosts-card__hw-item"
                                title={[netSample?.interfaceName, netBw].filter(Boolean).join(' · ')}
                              >
                                <span className="hosts-card__hw-label">
                                  {t('shell.nodes.hosts.metricNetwork')}
                                </span>
                                <span className="hosts-card__hw-detail">
                                  {netText}
                                  {telemetryPrefs.metrics.networkTraffic && netBw ? ` · ${netBw}` : ''}
                                </span>
                              </span>
                            ) : null}
                            {showSwapUptime ? (
                              <span className="hosts-card__hw-item">
                                <span className="hosts-card__hw-label">
                                  {t('shell.nodes.hosts.metricSwap')}
                                </span>
                                <span className="hosts-card__hw-detail">
                                  {t('shell.nodes.hosts.uptimeLabel', {
                                    value: formatUptimeDuration(sample?.uptimeSec, t),
                                  })}
                                </span>
                              </span>
                            ) : null}
                          </>
                        ) : (
                          <span className="hosts-card__hw-empty">
                            {snapshot.samplingResources ? (
                              <>
                                <Spinner size={10} /> {t('settings.hosts.sampling')}
                              </>
                            ) : sample === null ? (
                              t('settings.hosts.resourcesUnavailable')
                            ) : (
                              t('settings.hosts.resourcesNotSampled')
                            )}
                          </span>
                        )}
                      </div>
                      {(telemetryStatus && telemetryStatus !== 'fresh') || sample?.sampledAt ? (
                        <div className="hosts-card__meta-right">
                          {telemetryStatus && telemetryStatus !== 'fresh' ? (
                            <span className={`telemetry-status telemetry-status--${telemetryStatus}`}>
                              {telemetryStatusLabel(telemetryStatus, t)}
                            </span>
                          ) : null}
                          {sample?.sampledAt ? (
                            <span className="hosts-card__sampled">
                              {t('common.label.sampledAt', {
                                value: formatRelative(sample.sampledAt),
                              })}
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {trouble || probe || (telemetryStatus && telemetryStatus !== 'fresh' && localizedTelemetryError) ? (
                    <div className="hosts-card__notices">
                      {trouble ? (
                        <div className="hosts-card__notice hosts-card__notice--warn">
                          {hostStatus !== 'degraded' ? (
                            <span className="chip chip--warn">{trouble.label}</span>
                          ) : null}
                          {trouble.detail ? (
                            <span title={trouble.detail}>{trouble.detail}</span>
                          ) : null}
                        </div>
                      ) : null}
                      {telemetryStatus &&
                      telemetryStatus !== 'fresh' &&
                      localizedTelemetryError ? (
                        <div className="hosts-card__notice hosts-card__notice--muted">
                          <span title={localizedTelemetryError}>{localizedTelemetryError}</span>
                        </div>
                      ) : null}
                      {probe ? (
                        <div className="probe-badge hosts-card__probe">
                          <span className="probe-state">{probe.label}</span>
                          {probe.detail ? (
                            <span className="probe-detail">{probe.detail}</span>
                          ) : null}
                          {snapshot.probes[host.id]?.latencyMs !== undefined ? (
                            <span className="probe-latency">
                              {snapshot.probes[host.id]?.latencyMs} ms
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
        )}
      </section>

      <section
        className={`settings-section${showAgentsBody ? '' : ' settings-section--compact'}`}
        data-settings-section="agents"
        data-agents-collapsed={showAgentsBody ? 'false' : 'true'}
      >
        <div className="settings-section-head">
          <Bot size={13} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.section.agents')}</h3>
          <span className="settings-section-count">{snapshot.agents.length}</span>
          {!showAgentsBody ? (
            <span className="muted settings-agents-inline-hint">
              {t('settings.hosts.agentsCollapsedHint')}
            </span>
          ) : null}
          {snapshot.agents.length === 0 && !snapshot.agentToken ? (
            <button
              type="button"
              className="button button--small button--ghost settings-head-action"
              aria-expanded={showAgentsBody}
              data-testid="agents-collapse-toggle"
              onClick={() => setAgentsExpanded((open) => !open)}
            >
              {showAgentsBody ? (
                <ChevronDown size={12} aria-hidden="true" />
              ) : (
                <ChevronRight size={12} aria-hidden="true" />
              )}
              <span>
                {showAgentsBody
                  ? t('settings.hosts.agentsCollapse')
                  : t('settings.hosts.agentsExpand')}
              </span>
            </button>
          ) : null}
        </div>
        {showAgentsBody ? (
          <>
            <p className="settings-note" data-testid="agents-plain-desc">
              {t('settings.hosts.agentsDesc')}
            </p>
            {snapshot.agents.length === 0 ? (
              <div className="settings-loading">{t('settings.hosts.noAgents')}</div>
            ) : (
              <div className="host-list">
                {snapshot.agents.map((agent) => (
                  <div className="host-item" key={agent.id}>
                    <StatusDot status={agent.online ? 'online' : 'offline'} />
                    <div className="host-copy">
                      <div className="host-name">{agent.name}</div>
                      <div className="host-meta">
                        <span className="chip">
                          {t('settings.hosts.agentHosts', { count: agent.hosts })}
                        </span>
                        <span className={`chip${agent.online ? ' chip--ok' : ''}`}>
                          {agent.online
                            ? t('settings.hosts.agentOnline')
                            : t('settings.hosts.agentOffline')}
                        </span>
                        {agent.lastSeenAt ? (
                          <span className="muted">{formatRelative(agent.lastSeenAt)}</span>
                        ) : null}
                      </div>
                    </div>
                    <IconButton
                      icon={Trash2}
                      label={t('common.action.revokeAgentNamed', { name: agent.name })}
                      variant="danger"
                      onClick={() => actions.setRevokeAgentFor(agent.id)}
                    />
                  </div>
                ))}
              </div>
            )}
            {snapshot.revokeAgentFor ? (
              <div className="confirm-bar">
                <span>{t('settings.hosts.revokeAgentConfirm')}</span>
                <button
                  type="button"
                  className="button button--small"
                  onClick={() => actions.setRevokeAgentFor(null)}
                >
                  {t('common.action.cancel')}
                </button>
                <button
                  type="button"
                  className="button button--small button--danger"
                  disabled={snapshot.busy}
                  onClick={() => actions.revokeAgent(snapshot.revokeAgentFor!)}
                >
                  {t('common.action.revoke')}
                </button>
              </div>
            ) : null}
            <div className="create-agent">
              <input
                value={snapshot.agentName}
                placeholder={t('settings.hosts.agentName')}
                aria-label={t('settings.hosts.agentName')}
                onChange={(event) => actions.setAgentName(event.target.value)}
              />
              <button
                type="button"
                className="button button--small"
                disabled={snapshot.busy}
                onClick={actions.createAgent}
              >
                <Plus size={12} aria-hidden="true" />
                {t('common.action.createToken')}
              </button>
            </div>
            {snapshot.agentToken ? (
              <div className="agent-token">
                <div className="agent-token-head">
                  <span>{snapshot.agentToken.name}</span>
                  <button
                    type="button"
                    className="button button--small"
                    onClick={actions.copyToken}
                  >
                    <Copy size={12} aria-hidden="true" />
                    {snapshot.copied ? t('common.action.copied') : t('common.action.copy')}
                  </button>
                </div>
                <code className="agent-token-value">{snapshot.agentToken.token}</code>
              </div>
            ) : null}
          </>
        ) : null}
      </section>

      <section className="settings-section" data-settings-section="provider-auth">
        <div className="settings-section-head">
          <KeyRound size={13} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.section.providerAuth')}</h3>
          <span className="settings-section-count">
            {snapshot.providerAuth?.groups.length ?? 0}
          </span>
          <button
            type="button"
            className="button button--small button--ghost settings-head-action"
            aria-label={t('common.action.refreshProviderAuth')}
            disabled={snapshot.providerAuthBusy || snapshot.providerAuth === null}
            data-testid="provider-auth-refresh-all"
            onClick={() => actions.refreshProviderAuth()}
          >
            {snapshot.providerAuthBusyTarget === 'all' ? (
              <Spinner size={12} />
            ) : (
              <RefreshCw size={12} aria-hidden="true" />
            )}
            <span>
              {snapshot.providerAuthBusyTarget === 'all'
                ? t('settings.providerAuth.refreshing')
                : t('settings.providerAuth.refreshAllButton')}
            </span>
          </button>
        </div>
        {snapshot.providerAuthFeedback ? (
          <div
            className="provider-auth-feedback"
            role="status"
            data-testid="provider-auth-feedback"
          >
            {snapshot.providerAuthFeedback}
          </div>
        ) : null}
        {snapshot.providerAuthError ? (
          <p className="settings-note">{snapshot.providerAuthError}</p>
        ) : null}
        {snapshot.providerAuth === null ? (
          <div className="settings-loading">
            {t('settings.providerAuth.loading')}
          </div>
        ) : snapshot.providerAuth.groups.length === 0 ? (
          <p className="settings-note">{t('settings.providerAuth.empty')}</p>
        ) : (
          <div className="provider-auth-list">
            {snapshot.providerAuth.groups.map((group) => {
              const refreshingHost =
                snapshot.providerAuthBusyTarget === group.hostId ||
                snapshot.providerAuthBusyTarget === 'all';
              const matchingHost =
                snapshot.displayHosts?.find((entry) => entry.id === group.hostId) ??
                snapshot.hosts?.find((entry) => entry.id === group.hostId) ??
                null;
              const groupAssist = detectHostAssistIssue({
                host: matchingHost ?? { name: group.name, kind: group.kind },
                cliGroup: group,
              });

              return (
                <div className="provider-auth-group" key={group.hostId}>
                  <div className="provider-auth-group-head">
                    <span className="provider-auth-host">{group.name}</span>
                    <span className="chip">{group.kind}</span>
                    {groupAssist ? (
                      <button
                        type="button"
                        className="button button--small button--ghost host-assist-btn"
                        data-provider-auth-assist={group.hostId}
                        onClick={() =>
                          dispatchLaunchAssistSession({
                            prompt: groupAssist.prompt,
                            hostName: groupAssist.hostName,
                            kind: groupAssist.kind,
                          })
                        }
                      >
                        <Sparkles size={11} aria-hidden="true" />
                        <span>{t('settings.hosts.aiAssistShort')}</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="button button--small button--ghost"
                      aria-label={t('common.action.refreshProviderAuthNamed', {
                        name: group.name,
                      })}
                      disabled={snapshot.providerAuthBusy}
                      data-provider-auth-refresh={group.hostId}
                      onClick={() => actions.refreshProviderAuth([group.hostId])}
                    >
                      {refreshingHost ? (
                        <Spinner size={11} />
                      ) : (
                        <RefreshCw size={11} aria-hidden="true" />
                      )}
                      <span>
                        {refreshingHost
                          ? t('settings.providerAuth.refreshing')
                          : t('settings.providerAuth.refreshButton')}
                      </span>
                    </button>
                  </div>
                  <div className="provider-auth-grid">
                    {group.providers
                      .filter((row) => row.availability === 'available')
                      .map((row) => {
                      const badge = providerAuthBadge(row);
                      const showStale = shouldShowProviderAuthStaleBadge(row);

                      return (
                        <div
                          className="provider-auth-row"
                          key={row.provider}
                          data-provider-auth={row.provider}
                          data-provider-auth-host={group.hostId}
                          data-provider-auth-tone={badge.tone}
                        >
                          <span className="provider-auth-provider">
                            {PROVIDER_AUTH_LABELS[row.provider]}
                          </span>
                          <span
                            className={`chip provider-auth-badge provider-auth-badge--${badge.tone}`}
                            title={t(badge.detailKey)}
                          >
                            {t(badge.labelKey)}
                          </span>
                          {row.version ? (
                            <span className="provider-auth-version">v{row.version}</span>
                          ) : null}
                          {row.cachedAt ? (
                            <span className="provider-auth-age">
                              {t('settings.providerAuth.checkedAt', {
                                value: formatRelative(row.cachedAt),
                              })}
                            </span>
                          ) : null}
                          {showStale ? (
                            <span className="chip chip--warn" data-provider-auth-stale="true">
                              {t('settings.providerAuth.stale')}
                            </span>
                          ) : null}
                          <IconButton
                            icon={RefreshCw}
                            label={t('common.action.refreshProviderAuthNamed', {
                              name: `${group.name} · ${PROVIDER_AUTH_LABELS[row.provider]}`,
                            })}
                            className="provider-auth-row__refresh"
                            disabled={snapshot.providerAuthBusy}
                            onClick={() => actions.refreshProviderAuth([group.hostId])}
                          />
                        </div>
                      );
                      })}
                  </div>
                  {group.providers.some((row) => row.availability !== 'available') ? (
                    <p
                      className="provider-auth-unavailable"
                      data-provider-auth-unavailable={group.hostId}
                      title={group.providers
                        .filter((row) => row.availability !== 'available')
                        .map((row) => {
                          const badge = providerAuthBadge(row);
                          return `${PROVIDER_AUTH_LABELS[row.provider]}: ${t(badge.labelKey)}`;
                        })
                        .join(' · ')}
                    >
                      {t('settings.providerAuth.unavailableSummary', {
                        providers: group.providers
                          .filter((row) => row.availability !== 'available')
                          .map((row) => PROVIDER_AUTH_LABELS[row.provider])
                          .join(' · '),
                      })}
                    </p>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
        <ClaudeModeSettingsCard />
      </section>

      <section className="settings-section" data-settings-section="web-services">
        <div className="settings-section-head">
          <Globe size={13} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.section.webServices')}</h3>
        </div>
        <div className="settings-pref-row">
          <span className="settings-pref-label">{t('settings.section.webServices')}</span>
          <button
            type="button"
            className="button button--small button--ghost settings-head-action"
            onClick={() => actions.setServicesOpen(true)}
          >
            <Globe size={12} aria-hidden="true" />
            {t('common.action.openService')}
          </button>
        </div>
      </section>
    </>
  );
}
