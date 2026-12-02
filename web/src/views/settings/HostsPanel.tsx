import {
  Bot,
  Copy,
  FileDown,
  Globe,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Trash2,
} from 'lucide-react';
import { IconButton, Spinner, StatusDot } from '../../components/ui';
import {
  effectiveTelemetryStatus,
  environmentSummaryLabel,
  hostTrouble,
  probeSummary,
  resourceMetrics,
} from '../../lib/environmentsSummary';
import { formatRelative } from '../../lib/format';
import type { Host } from '../../lib/api';
import { TELEMETRY_LABELS, type SettingsPanelProps, shortVersion } from './view';
import { useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';

const TELEMETRY_KEYS: Record<string, MessageKey> = {
  fresh: 'settings.hosts.telemetryFresh',
  stale: 'settings.hosts.telemetryStale',
  offline: 'settings.hosts.telemetryOffline',
  unsupported: 'settings.hosts.telemetryUnknown',
  error: 'settings.hosts.telemetryError',
};

export function HostsPanel({ snapshot, actions }: SettingsPanelProps) {
  const { t } = useT();
  return (
    <>
      <section className="settings-section" data-settings-section="hosts">
        <div className="settings-section-head">
          <Server size={13} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.section.hosts')}</h3>
          <span className="settings-section-count">
            {environmentSummaryLabel(snapshot.hostCounts, t)}
          </span>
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
        {snapshot.displayHosts.length === 0 ? (
          <div className="settings-loading">{t('settings.hosts.empty')}</div>
        ) : (
          <div className="host-list">
            {snapshot.displayHosts.map((current, index) => {
              // The overlay preserves prop order, so this is the snapshot the
              // resolved row replaced; fall back to it if the list shifted.
              const host: Host = snapshot.hosts[index] ?? current;
              const enabled = current.enabled !== false;
              const sample = snapshot.telemetry[host.id];
              const metrics = resourceMetrics(sample ?? null, t);
              const telemetryStatus = effectiveTelemetryStatus(sample);
              const probe = probeSummary(snapshot.probes[host.id] ?? null, t);
              const trouble = hostTrouble(current);
              return (
                <div
                  className={`host-item${enabled ? '' : ' host-item--off'}`}
                  key={host.id}
                >
                  <StatusDot status={current.status} />
                  <div className="host-copy">
                    <div className="host-name">{current.name}</div>
                    <div className="host-meta">
                      <span className="chip">{current.kind}</span>
                      <span
                        className={`chip${
                          enabled && current.status === 'online' ? ' chip--ok' : ''
                        }`}
                      >
                        {enabled ? current.status : t('settings.hosts.disabled')}
                      </span>
                      <span className="muted" title={current.serverVersion ?? undefined}>
                        {enabled
                          ? shortVersion(current.serverVersion) ?? ''
                          : t('settings.hosts.hiddenFromRail')}
                      </span>
                      {trouble ? (
                        <span className="chip chip--warn" title={trouble.detail}>
                          {trouble.label}
                        </span>
                      ) : null}
                      {trouble?.detail ? (
                        <span className="muted" title={trouble.detail}>
                          {trouble.detail.length > 80
                            ? `${trouble.detail.slice(0, 77)}...`
                            : trouble.detail}
                        </span>
                      ) : null}
                    </div>
                    {enabled ? (
                      <div className="host-meta">
                        {telemetryStatus ? (
                          <span
                            className={`telemetry-status telemetry-status--${telemetryStatus}`}
                          >
                            {TELEMETRY_KEYS[telemetryStatus]
                              ? t(TELEMETRY_KEYS[telemetryStatus])
                              : TELEMETRY_LABELS[telemetryStatus] ?? telemetryStatus}
                          </span>
                        ) : snapshot.samplingResources ? (
                          <span className="muted">
                            <Spinner size={10} /> {t('settings.hosts.sampling')}
                          </span>
                        ) : (
                          <span className="muted">
                            {sample === null
                              ? t('settings.hosts.resourcesUnavailable')
                              : t('settings.hosts.resourcesNotSampled')}
                          </span>
                        )}
                        {metrics.map((metric) => (
                          <span className="muted" key={metric.key}>
                            {metric.label} {metric.percent}%
                          </span>
                        ))}
                        {sample?.sampledAt ? (
                          <span className="muted">
                            {t('common.label.sampledAt', {
                              value: formatRelative(sample.sampledAt),
                            })}
                          </span>
                        ) : null}
                        {telemetryStatus && telemetryStatus !== 'fresh' && sample?.error ? (
                          <span className="muted" title={sample.error}>
                            {sample.error.length > 120
                              ? `${sample.error.slice(0, 117)}...`
                              : sample.error}
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                    {probe ? (
                      <div className="probe-badge">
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
                  {enabled ? (
                    <IconButton
                      icon={RefreshCw}
                      label={t('common.action.probeHost', { name: current.name })}
                      disabled={snapshot.probeBusyId !== null}
                      onClick={() => actions.probeHost(host, current)}
                    />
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
              );
            })}
          </div>
        )}
      </section>

      <section className="settings-section" data-settings-section="agents">
        <div className="settings-section-head">
          <Bot size={13} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.section.agents')}</h3>
          <span className="settings-section-count">{snapshot.agents.length}</span>
        </div>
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
      </section>

      <section className="settings-section" data-settings-section="local-cli">
        <div className="settings-section-head">
          <Bot size={13} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.section.localCli')}</h3>
        </div>
        <div className="settings-pref-row settings-cli-head">
          <span className="settings-pref-label">{t('settings.section.localCli')}</span>
          <span className="settings-pref-state">
            {snapshot.localCliHost
              ? snapshot.localCliHost.name
              : t('settings.hosts.localCliNone')}
          </span>
          {snapshot.localCliHost ? (
            <>
              <button
                type="button"
                className="button button--small button--ghost"
                disabled={snapshot.localCliBusy}
                onClick={actions.checkLocalClis}
              >
                {snapshot.localCliBusy ? (
                  <Spinner size={12} />
                ) : (
                  <RefreshCw size={12} aria-hidden="true" />
                )}
                {t('common.action.checkAgain')}
              </button>
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={() => actions.onEditHost(snapshot.localCliHost!)}
              >
                <Pencil size={12} aria-hidden="true" />
                {t('common.action.hostSettings')}
              </button>
            </>
          ) : null}
        </div>
        {snapshot.localCliRows.length > 0 ? (
            <div
              className="remote-entry-list local-cli-list"
              aria-label={t('common.label.localCli')}
            >
            {snapshot.localCliRows.map((row) => (
              <div
                className="remote-entry-row local-cli-row"
                key={row.provider}
                data-cli-provider={row.provider}
              >
                <span className="remote-entry-label">{row.label}</span>
                <span
                  className={`remote-entry-value local-cli-value local-cli-value--${row.tone}`}
                >
                  <span className="local-cli-headline">{row.headline}</span>
                  <span className="local-cli-detail">{row.detail}</span>
                </span>
              </div>
            ))}
          </div>
        ) : (
          <p className="settings-note">
            {t('settings.hosts.localCliHint')}
          </p>
        )}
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
