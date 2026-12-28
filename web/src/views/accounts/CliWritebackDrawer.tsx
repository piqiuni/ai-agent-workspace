import { useState } from 'react';
import { AlertTriangle, Eye, History, RotateCcw, ShieldCheck, X } from 'lucide-react';
import type {
  CliWritebackBackupMeta,
  CliWritebackPreviewResponse,
  RelayStationSummary,
  RelayTargetId,
} from '../../lib/api/providerAccounts';
import { useT } from '../../i18n/store';
import '../../i18n/providerDiscoveryCatalogs';

const TARGET_ORDER: RelayTargetId[] = ['codex', 'claude-code', 'agy'];

export interface CliWritebackDrawerProps {
  station: RelayStationSummary;
  busy: boolean;
  preview?: CliWritebackPreviewResponse | null;
  backups?: CliWritebackBackupMeta[];
  errorCode?: string | null;
  errorMessage?: string | null;
  onClose: () => void;
  onPreview: (stationId: string, targets: RelayTargetId[]) => void;
  onApply: (input: { stationId: string; targets: RelayTargetId[]; expectedDigests: Record<string, string>; confirmed: boolean }) => void;
  onRefreshBackups: () => void;
  onRollback: (input: { backupId: string; confirmed: boolean }) => void;
}

export function CliWritebackDrawer({
  station,
  busy,
  preview = null,
  backups = [],
  errorCode = null,
  errorMessage = null,
  onClose,
  onPreview,
  onApply,
  onRefreshBackups,
  onRollback,
}: CliWritebackDrawerProps) {
  const { t } = useT();
  const [targets, setTargets] = useState<RelayTargetId[]>(
    station.targets.length > 0 ? station.targets : ['codex', 'claude-code', 'agy'],
  );
  const [confirmApply, setConfirmApply] = useState(false);
  const [selectedBackupId, setSelectedBackupId] = useState<string>(backups[0]?.backupId ?? '');
  const [confirmRollback, setConfirmRollback] = useState(false);

  const targetLabel = (id: RelayTargetId): string =>
    id === 'codex'
      ? t('settings.accounts.relayTargetCodex')
      : id === 'claude-code'
        ? t('settings.accounts.relayTargetClaude')
        : t('settings.accounts.relayTargetAgy');

  const toggleTarget = (id: RelayTargetId) => {
    setConfirmApply(false);
    setTargets((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const activeBackupId = backups.some((b) => b.backupId === selectedBackupId)
    ? selectedBackupId
    : backups[0]?.backupId ?? '';

  return (
    <aside className="accounts-writeback-drawer" role="region" aria-label={t('settings.accounts.writeback.title')} data-testid="cli-writeback-drawer">
      <header className="accounts-writeback-drawer__head">
        <div>
          <strong className="accounts-add-key-box__title">{t('settings.accounts.writeback.title')} — {station.name}</strong>
          <p className="accounts-note">{t('settings.accounts.writeback.desc')}</p>
        </div>
        <button type="button" className="button button--small button--ghost" data-testid="cli-writeback-close-btn" onClick={onClose}>
          <X size={12} aria-hidden="true" />
          <span>{t('settings.accounts.writeback.closeBtn')}</span>
        </button>
      </header>

      {station.boundNewApiToken ? (
        <div className="accounts-writeback-banner" data-testid="cli-writeback-token-banner">
          <ShieldCheck size={13} aria-hidden="true" />
          <span>
            {t('settings.accounts.writeback.tokenBanner', {
              name: station.boundNewApiToken.name,
              group: station.boundNewApiToken.group ?? 'default',
            })}
          </span>
        </div>
      ) : null}

      {errorCode === 'loopback_required' ? (
        <div className="accounts-drift-banner" role="alert" data-testid="cli-writeback-loopback-error">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{t('settings.accounts.writeback.loopbackError')}</span>
        </div>
      ) : errorCode === 'cli_writeback_revision_conflict' ? (
        <div className="accounts-drift-banner" role="alert" data-testid="cli-writeback-conflict-error">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{t('settings.accounts.writeback.conflictError')}</span>
        </div>
      ) : errorMessage ? (
        <div className="accounts-drift-banner" role="alert" data-testid="cli-writeback-error">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{errorMessage}</span>
        </div>
      ) : null}

      <div className="accounts-sync-checks">
        <span>{t('settings.accounts.writeback.targetsLabel')}</span>
        {TARGET_ORDER.map((target) => (
          <label key={target} className="accounts-inline-check">
            <input
              type="checkbox"
              checked={targets.includes(target)}
              data-writeback-target={target}
              onChange={() => toggleTarget(target)}
            />
            <span>{targetLabel(target)}</span>
          </label>
        ))}
        <button
          type="button"
          className="button button--small button--ghost"
          disabled={busy || targets.length === 0}
          data-testid="cli-writeback-preview-btn"
          onClick={() => {
            setConfirmApply(false);
            onPreview(station.id, targets);
          }}
        >
          <Eye size={12} aria-hidden="true" />
          <span>{t('settings.accounts.writeback.previewBtn')}</span>
        </button>
      </div>

      {preview?.warnings.includes('codex_oauth_will_be_replaced') ? (
        <div className="accounts-drift-banner" role="alert" data-testid="cli-writeback-oauth-warning">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{t('settings.accounts.writeback.oauthWarn')}</span>
        </div>
      ) : null}

      {!preview ? (
        <p className="accounts-empty">{t('settings.accounts.writeback.previewEmpty')}</p>
      ) : (
        <div className="accounts-writeback-diffs" data-testid="cli-writeback-diffs">
          {preview.files.map((file) => (
            <div key={file.fileKey} className="accounts-diff-card" data-writeback-diff-file={file.fileKey}>
              <div className="accounts-diff-card__head">
                <code className="account-relay-meta__url">{file.label}</code>
                <div className="account-card__badges">
                  {!file.existed ? <span className="chip chip--warn">{t('settings.accounts.writeback.newFileBadge')}</span> : null}
                  {!file.changed ? <span className="chip">{t('settings.accounts.writeback.noChangeBadge')}</span> : null}
                  {file.truncated ? <span className="chip chip--warn">{t('settings.accounts.writeback.truncatedBadge')}</span> : null}
                </div>
              </div>
              <pre className="accounts-diff-pre">
                {file.diffLines.map((line, idx) => {
                  const cls = line.startsWith('+') ? 'is-add' : line.startsWith('-') ? 'is-del' : '';
                  return (
                    <span key={`${file.fileKey}-${idx}`} className={`accounts-diff-line${cls ? ` ${cls}` : ''}`}>
                      {line}
                    </span>
                  );
                })}
              </pre>
            </div>
          ))}
        </div>
      )}

      <div className="accounts-writeback-confirm">
        <label className="accounts-inline-check">
          <input
            type="checkbox"
            checked={confirmApply}
            disabled={!preview || busy}
            data-testid="cli-writeback-confirm-apply"
            onChange={(e) => setConfirmApply(e.target.checked)}
          />
          <span>{t('settings.accounts.writeback.confirmApply')}</span>
        </label>
        <button
          type="button"
          className="button button--small button--primary"
          disabled={busy || !preview || !confirmApply}
          data-testid="cli-writeback-apply-btn"
          onClick={() => {
            if (!preview) return;
            onApply({
              stationId: station.id,
              targets: preview.targets,
              expectedDigests: preview.expectedDigests,
              confirmed: true,
            });
            setConfirmApply(false);
          }}
        >
          <ShieldCheck size={12} aria-hidden="true" />
          <span>{t('settings.accounts.writeback.applyBtn')}</span>
        </button>
      </div>

      <div className="accounts-writeback-backups" data-testid="cli-writeback-backups">
        <div className="accounts-add-key-box__head">
          <span className="accounts-add-key-box__title">
            <History size={12} aria-hidden="true" /> {t('settings.accounts.writeback.backupsHeading')}
          </span>
          <button type="button" className="button button--small button--ghost" disabled={busy} onClick={onRefreshBackups}>
            <span>{t('settings.accounts.writeback.backupsRefreshBtn')}</span>
          </button>
        </div>

        {backups.length === 0 ? (
          <p className="accounts-empty">{t('settings.accounts.writeback.backupsEmpty')}</p>
        ) : (
          <>
            <ul className="accounts-backups-list">
              {backups.map((b) => (
                <li key={b.backupId} className="accounts-backup-row" data-writeback-backup-id={b.backupId}>
                  <label className="accounts-inline-check">
                    <input
                      type="radio"
                      name="cli-writeback-backup"
                      checked={activeBackupId === b.backupId}
                      onChange={() => {
                        setSelectedBackupId(b.backupId);
                        setConfirmRollback(false);
                      }}
                    />
                    <span>
                      <code>{b.backupId}</code> · {b.stationName} ({b.files.map((f) => f.label).join(', ')})
                    </span>
                  </label>
                </li>
              ))}
            </ul>
            <div className="accounts-writeback-confirm">
              <label className="accounts-inline-check">
                <input
                  type="checkbox"
                  checked={confirmRollback}
                  disabled={!activeBackupId || busy}
                  data-testid="cli-writeback-confirm-rollback"
                  onChange={(e) => setConfirmRollback(e.target.checked)}
                />
                <span>{t('settings.accounts.writeback.confirmRollback')}</span>
              </label>
              <button
                type="button"
                className="button button--small button--ghost"
                disabled={busy || !activeBackupId || !confirmRollback}
                data-testid="cli-writeback-rollback-btn"
                onClick={() => {
                  if (!activeBackupId) return;
                  onRollback({ backupId: activeBackupId, confirmed: true });
                  setConfirmRollback(false);
                }}
              >
                <RotateCcw size={12} aria-hidden="true" />
                <span>{t('settings.accounts.writeback.rollbackBtn')}</span>
              </button>
            </div>
          </>
        )}
      </div>
    </aside>
  );
}
