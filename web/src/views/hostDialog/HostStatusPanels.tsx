import { Gauge, HardDrive, MemoryStick } from 'lucide-react';
import type { HostConfigInventory, HostTelemetry, ProbeResult } from '../../lib/api';
import { formatRelative, formatTelemetryExpiry } from '../../lib/format';
import { localizeHostError } from '../../lib/hostErrorLocale';
import type { Translator } from '../../i18n/store';
import {
  AVAILABILITY_LABELS,
  formatBytes,
  INVENTORY_GROUPS,
  PATH_STATE_LABELS,
  PROBE_KIND_LABELS,
  PROVIDER_PROBE_DETAILS,
  PROVIDER_PROBE_KIND_LABELS,
  TELEMETRY_LABELS,
} from './constants';

export function HostStatusPanels({
  probe,
  inventory,
  telemetry,
  t,
}: {
  probe: ProbeResult | null;
  inventory: HostConfigInventory | null;
  telemetry: HostTelemetry | null;
  t: Translator['t'];
}) {
  return (
    <>
      {probe ? (
        <div className={`probe-badge probe-badge--${probe.ok ? 'ok' : 'bad'}`}>
          <span className="probe-state">
            {probe.disabled
              ? t('dialog.host.disabled')
              : probe.ok
                ? t('dialog.host.reachable')
                : t('dialog.host.unreachable')}
          </span>
          <span className="probe-detail">
            {probe.sshReachable && !probe.ok && probe.kind === 'cli-missing'
              ? t('settings.hosts.degradedHint')
              : localizeHostError(probe.detail, t)}
          </span>
          {probe.kind && !probe.disabled ? (
            <span className="meta-chip">{t(PROBE_KIND_LABELS[probe.kind])}</span>
          ) : null}
          {probe.codexVersion && probe.codexVersion !== probe.detail ? (
            <span className="meta-chip">{probe.codexVersion}</span>
          ) : null}
          {probe.latencyMs !== undefined ? (
            <span className="probe-latency">{probe.latencyMs} ms</span>
          ) : null}
        </div>
      ) : null}

      {inventory ? (
        <div className="config-inventory">
          <div className="telemetry-head">
            <span className="telemetry-title">{t('dialog.host.configInventory')}</span>
            <span className="telemetry-status">
              {t('dialog.host.rev', { value: inventory.configRevision })}
            </span>
          </div>
          <div className="config-inventory-groups">
            {INVENTORY_GROUPS.map((group) => {
              const fields = inventory.fields.filter((field) => field.class === group.class);
              if (fields.length === 0) return null;
              return (
                <div className="config-inventory-row" key={group.class}>
                  <span className="config-inventory-label">{t(group.label)}</span>
                  <div className="config-inventory-fields">
                    {fields.map((field) => (
                      <span
                        className={`config-inventory-field${field.present ? '' : ' is-unset'}`}
                        title={
                          field.present
                            ? field.kind
                            : t('dialog.host.notConfigured', { kind: field.kind })
                        }
                        key={field.field}
                      >
                        {field.field}
                      </span>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
          {inventory.pathReferences.some((reference) => reference.state !== 'unset') ? (
            <div className="config-inventory-row">
              <span className="config-inventory-label">{t('dialog.host.pathReferences')}</span>
              <div className="config-inventory-fields">
                {inventory.pathReferences
                  .filter((reference) => reference.state !== 'unset')
                  .map((reference) => (
                    <span
                      className={`config-inventory-field${
                        reference.state === 'missing' || reference.state === 'error'
                          ? ' is-bad'
                          : reference.state === 'resolves'
                            ? ' is-ok'
                            : ''
                      }`}
                      title={`${t('dialog.host.pathReferenceTitle', {
                        scope: reference.scope,
                        state: t(PATH_STATE_LABELS[reference.state]),
                      })}${reference.kind ? ` (${reference.kind})` : ''}`}
                      key={reference.field}
                    >
                      {reference.field}: {t(PATH_STATE_LABELS[reference.state])}
                    </span>
                  ))}
              </div>
            </div>
          ) : null}
          <div className="config-inventory-row">
            <span className="config-inventory-label">{t('dialog.host.cachedProbes')}</span>
            <div className="config-inventory-fields">
              {inventory.providerProbes.some((entry) => entry.cached) ? (
                inventory.providerProbes
                  .filter((entry) => entry.cached)
                  .map((entry) => (
                    <span
                      className={`config-inventory-field${
                        entry.availability === 'available' ? ' is-ok' : ''
                      }`}
                      title={
                        entry.errorKind
                          ? t(PROVIDER_PROBE_DETAILS[entry.errorKind])
                          : entry.error ??
                            t('dialog.host.probeCached', { provider: entry.provider })
                      }
                      key={entry.provider}
                    >
                      {entry.provider}:{' '}
                      {t(
                        entry.availability
                          ? AVAILABILITY_LABELS[entry.availability]
                          : 'dialog.host.availabilityUnknown',
                      )}
                      {entry.version ? ` ${entry.version}` : ''}
                      {entry.errorKind
                        ? ` · ${t(PROVIDER_PROBE_KIND_LABELS[entry.errorKind])}`
                        : ''}
                    </span>
                  ))
              ) : (
                <span className="config-inventory-field is-unset">
                  {t('dialog.host.noneYet')}
                </span>
              )}
            </div>
          </div>
          {inventory.unknownFields.length > 0 ? (
            <div className="config-inventory-row">
              <span className="config-inventory-label">{t('dialog.host.unrecognized')}</span>
              <div className="config-inventory-fields">
                {inventory.unknownFields.map((field) => (
                  <span
                    className="config-inventory-field is-bad"
                    title={t('dialog.host.unknownStoredField')}
                    key={field.field}
                  >
                    {field.field} ({field.valueType})
                  </span>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {telemetry ? (
        <div className={`telemetry-panel telemetry-panel--${telemetry.status}`}>
          <div className="telemetry-head">
            <span className="telemetry-title">{t('dialog.host.resources')}</span>
            <span className={`telemetry-status telemetry-status--${telemetry.status}`}>
              {t(TELEMETRY_LABELS[telemetry.status])}
            </span>
          </div>
          <div className="telemetry-meta">
            {telemetry.sampledAt ? (
              <span className="muted">
                {t('dialog.host.sampled', {
                  value: formatRelative(telemetry.sampledAt),
                })}
              </span>
            ) : null}
            {formatTelemetryExpiry(telemetry.expiresAt) ? (
              <span className="muted">{formatTelemetryExpiry(telemetry.expiresAt)}</span>
            ) : null}
          </div>
          {telemetry.error ? (
            <div className="field-error">{localizeHostError(telemetry.error, t)}</div>
          ) : null}
          {telemetry.memory || telemetry.disk || telemetry.cpuPercent !== null ? (
            <div className="telemetry-grid">
              {telemetry.cpuPercent !== null ? (
                <div className="telemetry-metric">
                  <Gauge size={13} aria-hidden="true" />
                  <span>CPU</span>
                  <strong>{telemetry.cpuPercent}%</strong>
                  {telemetry.cpuCount || telemetry.cpuModel ? (
                    <small title={telemetry.cpuModel ?? undefined}>
                      {[
                        telemetry.cpuCount
                          ? t('shell.nodes.hosts.cores', { count: telemetry.cpuCount })
                          : '',
                        telemetry.cpuModel?.trim() || '',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </small>
                  ) : null}
                </div>
              ) : null}
              {telemetry.memory ? (
                <div className="telemetry-metric">
                  <MemoryStick size={13} aria-hidden="true" />
                  <span>{t('settings.hosts.metricMemory')}</span>
                  <strong>{telemetry.memory.percent}%</strong>
                  <small>
                    {formatBytes(telemetry.memory.usedBytes)} /{' '}
                    {formatBytes(telemetry.memory.totalBytes)}
                  </small>
                </div>
              ) : null}
              {telemetry.disk ? (
                <div className="telemetry-metric">
                  <HardDrive size={13} aria-hidden="true" />
                  <span>{t('settings.hosts.metricDisk')}</span>
                  <strong>{telemetry.disk.percent}%</strong>
                  <small>
                    {formatBytes(telemetry.disk.usedBytes)} /{' '}
                    {formatBytes(telemetry.disk.totalBytes)}
                  </small>
                </div>
              ) : null}
            </div>
          ) : null}
          {telemetry.gpu?.status === 'none' ? (
            <span className="field-hint">{t('shell.nodes.hosts.gpuNone')}</span>
          ) : telemetry.gpu === null ? (
            <span className="field-hint">{t('dialog.host.gpuUnavailable')}</span>
          ) : telemetry.gpu?.name ? (
            <span className="field-hint" title={telemetry.gpu.name}>
              GPU: {telemetry.gpu.name}
            </span>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
