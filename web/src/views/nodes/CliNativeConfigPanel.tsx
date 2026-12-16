import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Check, RefreshCw, RotateCcw, SlidersHorizontal, X } from 'lucide-react';
import {
  api,
  ApiError,
  type CliNativeApplyResponse,
  type CliNativeConfigView,
  type CliNativePreviewResponse,
  type Host,
  type ProfileV1,
} from '../../lib/api';
import { shortDigest } from '../../lib/wp11ProfilesModel';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/35-wp11-native.css');
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function CliNativeConfigPanel({
  profile,
  hosts,
  onClose,
}: {
  profile: ProfileV1;
  hosts: Host[];
  onClose: () => void;
}) {
  const { t } = useT();
  const eligibleHosts = useMemo(
    () =>
      hosts.filter(
        (host) =>
          host.enabled !== false &&
          (host.kind === 'local' || host.kind === 'ssh') &&
          (profile.hostBindings.length === 0 ||
            profile.hostBindings.some((binding) => binding.hostId === host.id)),
      ),
    [hosts, profile.hostBindings],
  );
  const [hostId, setHostId] = useState(eligibleHosts[0]?.id ?? '');
  const [view, setView] = useState<CliNativeConfigView | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<CliNativePreviewResponse | null>(null);
  const [applied, setApplied] = useState<CliNativeApplyResponse | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);

  const load = async (targetHostId = hostId) => {
    if (!targetHostId) return;
    setHostId(targetHostId);
    setBusy(true);
    setError('');
    setPreview(null);
    setApplied(null);
    try {
      const next = await api.cliConfig(targetHostId, profile.providerId);
      setView(next);
      setFields(next.fields);
    } catch (cause) {
      setView(null);
      setError(messageOf(cause, t('wp11.native.loadError')));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!hostId) return;
    void load(hostId);
  }, [hostId]);

  const previewConfig = async () => {
    if (!hostId || busy) return;
    setBusy(true);
    setError('');
    setApplied(null);
    try {
      setPreview(await api.previewCliConfig(hostId, profile.providerId, fields));
    } catch (cause) {
      setPreview(null);
      setError(messageOf(cause, t('wp11.native.previewError')));
    } finally {
      setBusy(false);
    }
  };

  const applyConfig = async () => {
    if (!hostId || !preview || !confirmed || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.applyCliConfig(
        hostId,
        profile.providerId,
        fields,
        preview.revision.digest,
      );
      setApplied(result);
      setConfirmed(false);
      await load(hostId);
    } catch (cause) {
      setApplied(null);
      setError(messageOf(cause, t('wp11.native.applyError')));
    } finally {
      setBusy(false);
    }
  };

  const rollback = async (backupId: string) => {
    if (!hostId || !confirmed || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.rollbackCliConfig(hostId, profile.providerId, backupId);
      setApplied(result);
      setConfirmed(false);
      await load(hostId);
    } catch (cause) {
      setError(messageOf(cause, t('wp11.native.rollbackError')));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="wp11-native" data-testid="wp11-native-config">
      <header className="wp11-form__head">
        <h3 className="wp11-form__title">
          <SlidersHorizontal size={14} aria-hidden="true" />
          <span>{t('wp11.native.title', { provider: profile.providerId })}</span>
        </h3>
        <button type="button" className="button button--small button--ghost" onClick={onClose}>
          <X size={12} aria-hidden="true" />
          <span>{t('wp11.profiles.cancel')}</span>
        </button>
      </header>

      <div className="wp11-form-grid">
        <label className="wp11-field">
          <span className="wp11-field__label">{t('wp11.native.host')}</span>
          <select value={hostId} onChange={(event) => void load(event.target.value)}>
            <option value="">{t('wp11.native.selectHost')}</option>
            {eligibleHosts.map((host) => (
              <option key={host.id} value={host.id}>{host.name}</option>
            ))}
          </select>
        </label>
      </div>

      {error ? <div className="field-error">{error}</div> : null}

      {view ? (
        <>
          <div className="wp11-kv">
            <span>{t('wp11.native.path')}:</span>
            <code className="canvas-code">{view.pathLabel}</code>
            <span className="canvas-chip">
              {view.available ? t('wp11.native.supported') : view.reason ?? view.code ?? t('wp11.native.unavailable')}
            </span>
            {view.revision ? (
              <code className="canvas-code" title={view.revision.digest}>
                {t('wp11.native.digest')}: {shortDigest(view.revision.digest)}
              </code>
            ) : null}
          </div>

          {view.available ? (
            <>
              <div className="wp11-tier-box">
                <div className="wp11-tier-box__head">
                  <span>{t('wp11.native.fieldsTitle')}</span>
                </div>
                <div className="wp11-form-grid">
                  {view.fieldsSupported.map((field) => (
                    <label className="wp11-field" key={field.path}>
                      <span className="wp11-field__label">{field.label}</span>
                      {field.kind === 'enum' ? (
                        <select
                          value={fields[field.path] ?? ''}
                          onChange={(event) =>
                            setFields((current) => ({
                              ...current,
                              [field.path]: event.target.value,
                            }))
                          }
                        >
                          <option value="">{t('wp11.profiles.fieldPermissionUnset')}</option>
                          {(field.choices ?? []).map((choice) => (
                            <option key={choice} value={choice}>{choice}</option>
                          ))}
                        </select>
                      ) : (
                        <input
                          type="text"
                          value={fields[field.path] ?? ''}
                          maxLength={field.maxLength}
                          onChange={(event) =>
                            setFields((current) => ({
                              ...current,
                              [field.path]: event.target.value,
                            }))
                          }
                        />
                      )}
                    </label>
                  ))}
                </div>
              </div>

              <label className="wp11-confirm">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(event) => setConfirmed(event.target.checked)}
                />
                <span>{t('wp11.native.confirmWrite')}</span>
              </label>

              <div className="canvas-card__actions">
                <button
                  type="button"
                  className="button button--small"
                  disabled={busy}
                  onClick={() => void previewConfig()}
                >
                  {busy ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden="true" />}
                  <span>{t('wp11.native.preview')}</span>
                </button>
                <button
                  type="button"
                  className="button button--small button--accent"
                  disabled={busy || !preview || !confirmed}
                  onClick={() => void applyConfig()}
                >
                  <Check size={12} aria-hidden="true" />
                  <span>{t('wp11.native.apply')}</span>
                </button>
              </div>

              {preview ? (
                <div className="wp11-preview" data-testid="wp11-native-preview">
                  <p className="canvas-note">
                    {t('wp11.native.previewSummary', {
                      changed: preview.diff.filter((row) => row.changed).length,
                      unknown: preview.unknownFieldCount,
                    })}
                  </p>
                  <table className="wp11-diff-table">
                    <thead>
                      <tr>
                        <th>{t('wp11.profiles.conflictColField')}</th>
                        <th>{t('wp11.profiles.conflictColServer')}</th>
                        <th>{t('wp11.profiles.conflictColLocal')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.diff.map((row) => (
                        <tr key={row.field}>
                          <td><code className="canvas-code">{row.field}</code></td>
                          <td>{row.current || '—'}</td>
                          <td>{row.target || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}

              {applied ? (
                <div className="wp11-banner wp11-banner--ok">
                  <div className="wp11-banner__row">
                    <Check size={13} aria-hidden="true" />
                    <span>
                      {t('wp11.native.applied', {
                        backup: applied.backupId || t('wp11.native.noBackup'),
                        digest: shortDigest(applied.revision.digest),
                      })}
                    </span>
                  </div>
                </div>
              ) : null}

              <p className="canvas-note">{t('wp11.native.effectiveAt')}</p>

              <div className="wp11-backups">
                <div className="wp11-tier-box__head">
                  <span>{t('wp11.native.backupsTitle')}</span>
                </div>
                {view.backups.length === 0 ? (
                  <p className="canvas-note">{t('wp11.native.noBackups')}</p>
                ) : (
                  <div className="canvas-list">
                    {view.backups.map((backup) => (
                      <div className="canvas-row" key={backup.backupId}>
                        <div className="canvas-row__main">
                          <code className="canvas-code">{backup.backupId}</code>
                          <span className="canvas-note">
                            {new Date(backup.createdAt).toLocaleString()} · {backup.size} B
                          </span>
                        </div>
                        <div className="canvas-row__actions">
                          <button
                            type="button"
                            className="button button--small button--ghost"
                            disabled={busy || !confirmed}
                            onClick={() => void rollback(backup.backupId)}
                          >
                            <RotateCcw size={11} aria-hidden="true" />
                            <span>{t('wp11.native.rollback')}</span>
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="wp11-banner wp11-banner--warn">
              <div className="wp11-banner__row">
                <AlertTriangle size={12} aria-hidden="true" />
                <span>{view.reason ?? t('wp11.native.unavailable')}</span>
              </div>
            </div>
          )}
        </>
      ) : busy ? (
        <div className="canvas-note"><Spinner size={12} /> {t('wp11.native.loading')}</div>
      ) : null}
    </section>
  );
}
