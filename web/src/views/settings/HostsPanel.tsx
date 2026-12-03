import {
  Bot,
  Copy,
  FileDown,
  Globe,
  KeyRound,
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
import { PROVIDER_AUTH_LABELS, providerAuthBadge } from '../../lib/providerAuth';
import type { Host } from '../../lib/api';
import { TELEMETRY_LABELS, type SettingsPanelProps, shortVersion } from './view';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';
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
              const trouble = hostTrouble(current, t);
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

      <section className="settings-section" data-settings-section="provider-auth">
        <div className="settings-section-head">
          <KeyRound size={13} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.section.providerAuth')}</h3>
          <span className="settings-section-count">
            {snapshot.providerAuth?.groups.length ?? 0}
          </span>
          <IconButton
            icon={RefreshCw}
            label={t('common.action.refreshProviderAuth')}
            disabled={snapshot.providerAuthBusy || snapshot.providerAuth === null}
            onClick={() => actions.refreshProviderAuth()}
          />
        </div>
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
            {snapshot.providerAuth.groups.map((group) => (
              <div className="provider-auth-group" key={group.hostId}>
                <div className="provider-auth-group-head">
                  <span className="provider-auth-host">{group.name}</span>
                  <span className="chip">{group.kind}</span>
                  <IconButton
                    icon={RefreshCw}
                    label={t('common.action.refreshProviderAuthNamed', {
                      name: group.name,
                    })}
                    disabled={snapshot.providerAuthBusy}
                    onClick={() => actions.refreshProviderAuth([group.hostId])}
                  />
                </div>
                <div className="provider-auth-grid">
                  {group.providers.map((row) => {
                    const badge = providerAuthBadge(row);
                    return (
                      <div
                        className="provider-auth-row"
                        key={row.provider}
                        data-provider-auth={row.provider}
                        data-provider-auth-host={group.hostId}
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
                          <span className="muted">v{row.version}</span>
                        ) : null}
                        {row.cachedAt ? (
                          <span className="provider-auth-age">
                            {t('settings.providerAuth.checkedAt', {
                              value: formatRelative(row.cachedAt),
                            })}
                          </span>
                        ) : null}
                        {row.stale ? (
                          <span className="chip chip--warn">
                            {t('settings.providerAuth.stale')}
                          </span>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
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
