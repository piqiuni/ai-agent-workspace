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

export function HostsPanel({ snapshot, actions }: SettingsPanelProps) {
  return (
    <>
      <section className="settings-section" data-settings-section="hosts">
        <div className="settings-section-head">
          <Server size={13} aria-hidden="true" />
          <h3 className="settings-section-title">Hosts</h3>
          <span className="settings-section-count">
            {environmentSummaryLabel(snapshot.hostCounts)}
          </span>
          <IconButton
            icon={RefreshCw}
            label="Refresh resources"
            disabled={snapshot.samplingResources}
            onClick={actions.sampleResources}
          />
          <button
            type="button"
            className="button button--small button--ghost settings-head-action"
            onClick={actions.onAddHost}
          >
            <Plus size={12} aria-hidden="true" />
            Add host
          </button>
          <button
            type="button"
            className="button button--small button--ghost settings-head-action"
            onClick={actions.onImportSshConfig}
          >
            <FileDown size={12} aria-hidden="true" />
            Import from SSH config
          </button>
        </div>
        {snapshot.displayHosts.length === 0 ? (
          <div className="settings-loading">No hosts yet</div>
        ) : (
          <div className="host-list">
            {snapshot.displayHosts.map((current, index) => {
              // The overlay preserves prop order, so this is the snapshot the
              // resolved row replaced; fall back to it if the list shifted.
              const host: Host = snapshot.hosts[index] ?? current;
              const enabled = current.enabled !== false;
              const sample = snapshot.telemetry[host.id];
              const metrics = resourceMetrics(sample ?? null);
              const telemetryStatus = effectiveTelemetryStatus(sample);
              const probe = probeSummary(snapshot.probes[host.id] ?? null);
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
                        {enabled ? current.status : 'disabled'}
                      </span>
                      <span className="muted" title={current.serverVersion ?? undefined}>
                        {enabled
                          ? shortVersion(current.serverVersion) ?? ''
                          : 'hidden from rail'}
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
                            {TELEMETRY_LABELS[telemetryStatus] ?? telemetryStatus}
                          </span>
                        ) : snapshot.samplingResources ? (
                          <span className="muted">
                            <Spinner size={10} /> Sampling resources
                          </span>
                        ) : (
                          <span className="muted">
                            {sample === null
                              ? 'Resources unavailable'
                              : 'Resources not sampled'}
                          </span>
                        )}
                        {metrics.map((metric) => (
                          <span className="muted" key={metric.key}>
                            {metric.label} {metric.percent}%
                          </span>
                        ))}
                        {sample?.sampledAt ? (
                          <span className="muted">
                            sampled {formatRelative(sample.sampledAt)}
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
                      label={`Probe ${current.name}`}
                      disabled={snapshot.probeBusyId !== null}
                      onClick={() => actions.probeHost(host, current)}
                    />
                  ) : null}
                  <button
                    type="button"
                    className={`toggle${enabled ? ' is-on' : ''}`}
                    aria-pressed={enabled}
                    aria-label={`${enabled ? 'Disable' : 'Enable'} ${current.name}`}
                    title={enabled ? 'Disable host' : 'Enable host'}
                    disabled={snapshot.busy}
                    onClick={() => actions.toggleHost(host, current)}
                  >
                    <span className="toggle-knob" aria-hidden="true" />
                  </button>
                  <IconButton
                    icon={Pencil}
                    label={`Edit ${current.name}`}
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
          <h3 className="settings-section-title">Agents</h3>
          <span className="settings-section-count">{snapshot.agents.length}</span>
        </div>
        {snapshot.agents.length === 0 ? (
          <div className="settings-loading">No agents paired</div>
        ) : (
          <div className="host-list">
            {snapshot.agents.map((agent) => (
              <div className="host-item" key={agent.id}>
                <StatusDot status={agent.online ? 'online' : 'offline'} />
                <div className="host-copy">
                  <div className="host-name">{agent.name}</div>
                  <div className="host-meta">
                    <span className="chip">{agent.hosts} hosts</span>
                    <span className={`chip${agent.online ? ' chip--ok' : ''}`}>
                      {agent.online ? 'online' : 'offline'}
                    </span>
                    {agent.lastSeenAt ? (
                      <span className="muted">{formatRelative(agent.lastSeenAt)}</span>
                    ) : null}
                  </div>
                </div>
                <IconButton
                  icon={Trash2}
                  label={`Revoke ${agent.name}`}
                  variant="danger"
                  onClick={() => actions.setRevokeAgentFor(agent.id)}
                />
              </div>
            ))}
          </div>
        )}
        {snapshot.revokeAgentFor ? (
          <div className="confirm-bar">
            <span>Revoke this agent? Its hosts will disappear.</span>
            <button
              type="button"
              className="button button--small"
              onClick={() => actions.setRevokeAgentFor(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="button button--small button--danger"
              disabled={snapshot.busy}
              onClick={() => actions.revokeAgent(snapshot.revokeAgentFor!)}
            >
              Revoke
            </button>
          </div>
        ) : null}
        <div className="create-agent">
          <input
            value={snapshot.agentName}
            placeholder="Agent name"
            aria-label="Agent name"
            onChange={(event) => actions.setAgentName(event.target.value)}
          />
          <button
            type="button"
            className="button button--small"
            disabled={snapshot.busy}
            onClick={actions.createAgent}
          >
            <Plus size={12} aria-hidden="true" />
            Create token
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
                {snapshot.copied ? 'Copied' : 'Copy'}
              </button>
            </div>
            <code className="agent-token-value">{snapshot.agentToken.token}</code>
          </div>
        ) : null}
      </section>

      <section className="settings-section" data-settings-section="local-cli">
        <div className="settings-section-head">
          <Bot size={13} aria-hidden="true" />
          <h3 className="settings-section-title">Local CLI</h3>
        </div>
        <div className="settings-pref-row settings-cli-head">
          <span className="settings-pref-label">Local CLI</span>
          <span className="settings-pref-state">
            {snapshot.localCliHost ? snapshot.localCliHost.name : 'No enabled local Host'}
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
                Check again
              </button>
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={() => actions.onEditHost(snapshot.localCliHost!)}
              >
                <Pencil size={12} aria-hidden="true" />
                Host settings
              </button>
            </>
          ) : null}
        </div>
        {snapshot.localCliRows.length > 0 ? (
          <div className="remote-entry-list local-cli-list" aria-label="Local CLI">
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
            Enable a Local Host to check Codex, Claude, and AGY on this computer.
          </p>
        )}
      </section>

      <section className="settings-section" data-settings-section="web-services">
        <div className="settings-section-head">
          <Globe size={13} aria-hidden="true" />
          <h3 className="settings-section-title">Web services</h3>
        </div>
        <div className="settings-pref-row">
          <span className="settings-pref-label">Services</span>
          <button
            type="button"
            className="button button--small button--ghost settings-head-action"
            onClick={() => actions.setServicesOpen(true)}
          >
            <Globe size={12} aria-hidden="true" />
            Open service
          </button>
        </div>
      </section>
    </>
  );
}
