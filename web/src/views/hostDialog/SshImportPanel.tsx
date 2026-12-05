import { useMemo, useState } from 'react';
import { CheckSquare, FileDown, RefreshCw, Search, Shuffle, Square, X } from 'lucide-react';
import type { SshConfigCandidate, SshConfigImportResult } from '../../lib/api';
import { FieldError, IconButton, Spinner } from '../../components/ui';
import type { Translator } from '../../i18n/store';
import { sshSkipLabel } from './constants';
import { filterSshCandidates } from './sshImportHelpers';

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
  onSelectAllVisible,
  onDeselectAllVisible,
  onInvertVisible,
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
  onSelectAllVisible: (visible: SshConfigCandidate[]) => void;
  onDeselectAllVisible: (visible: SshConfigCandidate[]) => void;
  onInvertVisible: (visible: SshConfigCandidate[]) => void;
  onImportSelected: () => void;
  t: Translator['t'];
}) {
  const [searchQuery, setSearchQuery] = useState('');
  const visibleCandidates = useMemo(
    () => filterSshCandidates(sshImportable, searchQuery),
    [sshImportable, searchQuery],
  );
  const visibleSelectedCount = visibleCandidates.filter((candidate) =>
    sshSelectedAliases.includes(candidate.alias),
  ).length;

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
            <>
              <div className="ssh-import-toolbar">
                <div className="ssh-import-search">
                  <Search size={12} className="ssh-import-search-icon" aria-hidden="true" />
                  <input
                    type="search"
                    value={searchQuery}
                    placeholder={t('settings.sshImport.searchPlaceholder')}
                    aria-label={t('settings.sshImport.searchPlaceholder')}
                    onChange={(event) => setSearchQuery(event.target.value)}
                  />
                </div>
                <div className="ssh-import-batch-actions">
                  <button
                    type="button"
                    className="button button--small button--ghost"
                    disabled={visibleCandidates.length === 0}
                    onClick={() => onSelectAllVisible(visibleCandidates)}
                  >
                    <CheckSquare size={12} aria-hidden="true" />
                    {t('settings.sshImport.selectAll')}
                  </button>
                  <button
                    type="button"
                    className="button button--small button--ghost"
                    disabled={visibleSelectedCount === 0}
                    onClick={() => onDeselectAllVisible(visibleCandidates)}
                  >
                    <Square size={12} aria-hidden="true" />
                    {t('settings.sshImport.deselectAll')}
                  </button>
                  <button
                    type="button"
                    className="button button--small button--ghost"
                    disabled={visibleCandidates.length === 0}
                    onClick={() => onInvertVisible(visibleCandidates)}
                  >
                    <Shuffle size={12} aria-hidden="true" />
                    {t('settings.sshImport.invert')}
                  </button>
                </div>
              </div>

              {visibleCandidates.length === 0 ? (
                <div className="settings-note">{t('settings.sshImport.noMatch')}</div>
              ) : (
                <div className="ssh-import-list">
                  {visibleCandidates.map((candidate) => (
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
                        <span className="ssh-import-primary">
                          <span className="ssh-import-alias">{candidate.alias}</span>
                          {candidate.target && candidate.target !== candidate.alias ? (
                            <span className="ssh-import-target">{candidate.target}</span>
                          ) : null}
                        </span>
                        <span className="host-meta ssh-import-meta">
                          {candidate.hostName && candidate.hostName !== candidate.alias ? (
                            <span className="chip ssh-import-tag">{candidate.hostName}</span>
                          ) : null}
                          {candidate.user ? (
                            <span className="chip ssh-import-tag">
                              {t('dialog.host.user', { name: candidate.user })}
                            </span>
                          ) : null}
                          {candidate.port ? (
                            <span className="chip ssh-import-tag">
                              {t('dialog.host.port', { port: candidate.port })}
                            </span>
                          ) : null}
                          {candidate.aliases.length > 1 ? (
                            <span className="chip ssh-import-tag">
                              {t('dialog.host.aliases', {
                                count: candidate.aliases.length,
                              })}
                            </span>
                          ) : null}
                          {candidate.identityFile ? (
                            <span
                              className="muted ssh-import-key"
                              title={candidate.identityFile}
                            >
                              {t('dialog.host.key', { path: candidate.identityFile })}
                            </span>
                          ) : null}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>
              )}
            </>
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
              {searchQuery.trim()
                ? t('settings.sshImport.filteredSummary', {
                    shown: visibleCandidates.length,
                    selected: sshSelectedCount,
                    total: sshImportable.length,
                  })
                : t('dialog.host.selectedCount', {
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
