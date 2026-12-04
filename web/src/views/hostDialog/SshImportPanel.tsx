import { FileDown, RefreshCw, X } from 'lucide-react';
import type { SshConfigCandidate, SshConfigImportResult } from '../../lib/api';
import { FieldError, IconButton, Spinner } from '../../components/ui';
import type { Translator } from '../../i18n/store';
import { sshSkipLabel } from './constants';

export function SshImportPanel({
  sshConfig,
  sshConfigBusy,
  sshConfigError,
  sshImportable,
  sshSelectedAliases,
  sshSelectedCount,
  onReload,
  onClose,
  onToggleAlias,
  onImportSelected,
  t,
}: {
  sshConfig: SshConfigImportResult | null;
  sshConfigBusy: boolean;
  sshConfigError: string;
  sshImportable: SshConfigCandidate[];
  sshSelectedAliases: string[];
  sshSelectedCount: number;
  onReload: () => void;
  onClose: () => void;
  onToggleAlias: (alias: string) => void;
  onImportSelected: () => void;
  t: Translator['t'];
}) {
  return (
    <div className="ssh-import-panel">
      <div className="ssh-import-head">
        <FileDown size={13} aria-hidden="true" />
        <span className="ssh-import-title">{t('dialog.host.sshConfigHosts')}</span>
        {sshConfig ? <span className="meta-chip">{sshConfig.source}</span> : null}
        <IconButton
          icon={RefreshCw}
          label={t('dialog.host.reloadSsh')}
          disabled={sshConfigBusy}
          onClick={onReload}
        />
        <IconButton icon={X} label={t('dialog.host.closeSsh')} onClick={onClose} />
      </div>

      {sshConfigBusy && !sshConfig ? (
        <div className="settings-loading">
          <Spinner size={12} /> {t('dialog.host.readingSsh')}
        </div>
      ) : null}
      <FieldError>{sshConfigError}</FieldError>

      {sshConfig ? (
        <>
          {sshImportable.length === 0 ? (
            <div className="settings-note">{t('dialog.host.noImportable')}</div>
          ) : (
            <div className="ssh-import-list">
              {sshImportable.map((candidate) => (
                <label className="ssh-import-row" key={candidate.alias}>
                  <input
                    type="checkbox"
                    checked={sshSelectedAliases.includes(candidate.alias)}
                    aria-label={t('dialog.host.importAlias', {
                      name: candidate.alias,
                    })}
                    onChange={() => onToggleAlias(candidate.alias)}
                  />
                  <span className="ssh-import-copy">
                    <span className="ssh-import-alias">{candidate.alias}</span>
                    <span className="ssh-import-target">{candidate.target}</span>
                    <span className="host-meta">
                      {candidate.user ? (
                        <span className="chip">
                          {t('dialog.host.user', { name: candidate.user })}
                        </span>
                      ) : null}
                      {candidate.port ? (
                        <span className="chip">
                          {t('dialog.host.port', { port: candidate.port })}
                        </span>
                      ) : null}
                      {candidate.identityFile ? (
                        <span className="muted" title={candidate.identityFile}>
                          {t('dialog.host.key', { path: candidate.identityFile })}
                        </span>
                      ) : null}
                      {candidate.aliases.length > 1 ? (
                        <span className="chip">
                          {t('dialog.host.aliases', {
                            count: candidate.aliases.length,
                          })}
                        </span>
                      ) : null}
                    </span>
                  </span>
                </label>
              ))}
            </div>
          )}

          {sshConfig.skipped.length > 0 ? (
            <div className="ssh-import-skips">
              {sshConfig.skipped.map((skip, index) => (
                <div className="ssh-import-skip" key={`${skip.reason}:${index}`}>
                  <span className="chip chip--warn">{t(sshSkipLabel(skip))}</span>
                  <span className="muted" title={skip.detail}>
                    {skip.aliases.join(', ')}
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          <div className="ssh-import-actions">
            <span className="muted">
              {t('dialog.host.selectedCount', {
                selected: sshSelectedCount,
                total: sshImportable.length,
              })}
            </span>
            <button
              type="button"
              className="button button--small button--accent"
              disabled={sshConfigBusy || sshSelectedCount === 0}
              onClick={onImportSelected}
            >
              {sshConfigBusy ? <Spinner size={12} /> : null}
              {sshSelectedCount === 1
                ? t('dialog.host.importHost')
                : t('dialog.host.importHosts', { count: sshSelectedCount })}
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
}
