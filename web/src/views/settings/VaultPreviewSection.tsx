import { AlertTriangle, Check, RotateCcw } from 'lucide-react';
import { FieldError, Spinner } from '../../components/ui';
import type {
  VaultPreviewResponse,
  VaultRestoreReport,
  VaultRestoreSections,
} from '../../lib/api';
import { useT } from '../../i18n/store';
import '../../i18n/vaultCatalogs';

export interface VaultPreviewSectionProps {
  preview: VaultPreviewResponse | null;
  report: VaultRestoreReport | null;
  sections: Required<VaultRestoreSections>;
  overwriteExisting: boolean;
  confirmOpen: boolean;
  restoreBusy: boolean;
  restoreError: string;
  onToggleSection: (key: keyof Required<VaultRestoreSections>) => void;
  onSetOverwrite: (checked: boolean) => void;
  onOpenConfirm: () => void;
  onCancelConfirm: () => void;
  onConfirmRestore: () => void;
}

export function VaultPreviewSection({
  preview,
  report,
  sections,
  overwriteExisting,
  confirmOpen,
  restoreBusy,
  restoreError,
  onToggleSection,
  onSetOverwrite,
  onOpenConfirm,
  onCancelConfirm,
  onConfirmRestore,
}: VaultPreviewSectionProps) {
  const { t } = useT();
  const anySectionSelected =
    sections.hosts || sections.usageSettings || sections.plugins || sections.workspaces;

  const selectedLabels: string[] = [];
  if (sections.hosts) selectedLabels.push(t('vault.preview.sectionHosts'));
  if (sections.usageSettings) selectedLabels.push(t('vault.preview.sectionUsage'));
  if (sections.plugins) selectedLabels.push(t('vault.preview.sectionPlugins'));
  if (sections.workspaces) selectedLabels.push(t('vault.preview.sectionWorkspaces'));

  return (
    <>
      {preview ? (
        <div className="vault-preview-box" data-testid="vault-preview-box">
          <div className="vault-preview-head">
            <span className="vault-verified-pill">
              <Check size={12} aria-hidden="true" />
              {t('vault.preview.verifiedBadge')}
            </span>
            <span className="vault-preview-meta">
              {t('vault.preview.meta', {
                schema: preview.schemaVersion,
                version: preview.appVersion,
                time: preview.exportedAt,
              })}
            </span>
          </div>

          <div className="vault-diff-grid">
            <div className="vault-diff-card">
              <label className="vault-diff-toggle">
                <input
                  type="checkbox"
                  checked={sections.hosts}
                  onChange={() => onToggleSection('hosts')}
                />
                <span>{t('vault.preview.sectionHosts')}</span>
              </label>
              <span className="vault-diff-counts">
                {t('vault.preview.countsHosts', {
                  add: preview.hosts.add.length,
                  update: preview.hosts.update.length,
                  unchanged: preview.hosts.unchanged.length,
                })}
              </span>
              <ul className="vault-diff-list">
                {preview.hosts.add.map((name) => (
                  <li className="vault-diff-tag vault-diff-tag--add" key={`h-add-${name}`}>
                    +{name}
                  </li>
                ))}
                {preview.hosts.update.map((name) => (
                  <li className="vault-diff-tag vault-diff-tag--update" key={`h-upd-${name}`}>
                    ~{name}
                  </li>
                ))}
              </ul>
            </div>

            <div className="vault-diff-card">
              <label className="vault-diff-toggle">
                <input
                  type="checkbox"
                  checked={sections.usageSettings}
                  onChange={() => onToggleSection('usageSettings')}
                />
                <span>{t('vault.preview.sectionUsage')}</span>
              </label>
              <span className="vault-diff-counts">
                {preview.usageSettings.hasChanges
                  ? t('vault.preview.countsUsageChanged')
                  : t('vault.preview.countsUsageUnchanged')}
              </span>
            </div>

            <div className="vault-diff-card">
              <label className="vault-diff-toggle">
                <input
                  type="checkbox"
                  checked={sections.plugins}
                  onChange={() => onToggleSection('plugins')}
                />
                <span>{t('vault.preview.sectionPlugins')}</span>
              </label>
              <span className="vault-diff-counts">
                {t('vault.preview.countsPlugins', {
                  add: preview.plugins.add.length,
                  update: preview.plugins.update.length,
                  unchanged: preview.plugins.unchanged.length,
                  invalid: preview.plugins.invalid.length,
                })}
              </span>
              <ul className="vault-diff-list">
                {preview.plugins.add.map((id) => (
                  <li className="vault-diff-tag vault-diff-tag--add" key={`p-add-${id}`}>
                    +{id}
                  </li>
                ))}
                {preview.plugins.update.map((id) => (
                  <li className="vault-diff-tag vault-diff-tag--update" key={`p-upd-${id}`}>
                    ~{id}
                  </li>
                ))}
                {preview.plugins.invalid.map((item) => (
                  <li
                    className="vault-diff-tag vault-diff-tag--invalid"
                    key={`p-inv-${item.index}`}
                    title={item.reason}
                  >
                    !{item.id ?? `#${item.index + 1}`}
                  </li>
                ))}
              </ul>
            </div>

            <div className="vault-diff-card">
              <label className="vault-diff-toggle">
                <input
                  type="checkbox"
                  checked={sections.workspaces}
                  onChange={() => onToggleSection('workspaces')}
                />
                <span>{t('vault.preview.sectionWorkspaces')}</span>
              </label>
              <span className="vault-diff-counts">
                {t('vault.preview.countsWorkspaces', {
                  add: preview.workspaces.add.length,
                  unchanged: preview.workspaces.unchanged.length,
                })}
              </span>
              <ul className="vault-diff-list">
                {preview.workspaces.add.map((item) => (
                  <li className="vault-diff-tag vault-diff-tag--add" key={`w-add-${item}`}>
                    +{item}
                  </li>
                ))}
              </ul>
            </div>
          </div>

          <label className="vault-overwrite-toggle">
            <input
              type="checkbox"
              checked={overwriteExisting}
              onChange={(event) => onSetOverwrite(event.target.checked)}
            />
            <span>{t('vault.preview.overwriteLabel')}</span>
          </label>

          {confirmOpen ? (
            <div
              className="vault-confirm-box"
              role="alertdialog"
              aria-label={t('vault.restore.confirmTitle')}
            >
              <strong>{t('vault.restore.confirmTitle')}</strong>
              <span>
                {t('vault.restore.confirmBody', {
                  sections: selectedLabels.join(', '),
                  overwrite: overwriteExisting
                    ? t('vault.restore.overwriteOn')
                    : t('vault.restore.overwriteOff'),
                })}
              </span>
              <div className="vault-actions-row">
                <button
                  type="button"
                  className="button button--small button--ghost"
                  disabled={restoreBusy}
                  onClick={onCancelConfirm}
                >
                  {t('common.action.cancel')}
                </button>
                <button
                  type="button"
                  className="button button--small"
                  disabled={restoreBusy || !anySectionSelected}
                  onClick={onConfirmRestore}
                  data-testid="vault-confirm-restore-button"
                >
                  {restoreBusy ? <Spinner size={12} /> : <RotateCcw size={12} aria-hidden="true" />}
                  {restoreBusy ? t('vault.restore.busy') : t('vault.restore.confirmAction')}
                </button>
              </div>
            </div>
          ) : (
            <div className="vault-actions-row">
              <button
                type="button"
                className="button button--small"
                disabled={!anySectionSelected || restoreBusy}
                onClick={onOpenConfirm}
                data-testid="vault-restore-button"
              >
                <RotateCcw size={12} aria-hidden="true" />
                {t('vault.restore.action')}
              </button>
              {!anySectionSelected ? (
                <span className="vault-card-desc">{t('vault.preview.selectAtLeastOne')}</span>
              ) : null}
            </div>
          )}
          <FieldError>{restoreError}</FieldError>
        </div>
      ) : null}

      {report ? (
        <div className="vault-report-box" data-testid="vault-restore-report">
          <h5>{t('vault.report.title')}</h5>
          <ul className="vault-report-list">
            <li>
              {t('vault.report.hosts', {
                restored: report.restored.hosts,
                skipped: report.skipped.hosts,
              })}
            </li>
            <li>
              {t('vault.report.usage', {
                state: report.restored.usageSettings
                  ? t('vault.report.usageRestored')
                  : t('vault.report.usageSkipped'),
              })}
            </li>
            <li>
              {t('vault.report.plugins', {
                restored: report.restored.plugins,
                skipped: report.skipped.plugins,
              })}
            </li>
            <li>
              {t('vault.report.workspaces', {
                restored: report.restored.workspaces,
                skipped: report.skipped.workspaces,
              })}
            </li>
          </ul>
          {report.errors.length > 0 ? (
            <div className="vault-report-errors">
              <AlertTriangle size={13} aria-hidden="true" />{' '}
              <span>{t('vault.report.errorsHeading', { count: report.errors.length })}</span>
              <ul>
                {report.errors.map((issue, idx) => (
                  <li key={`${issue.section}-${issue.item}-${idx}`}>
                    <code>{issue.item}</code>: {issue.message}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
