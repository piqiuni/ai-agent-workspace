import { Archive, Check, FileDiff, Pencil, X } from 'lucide-react';
import type { Workspace } from '../../../lib/api';
import { FieldError, Spinner } from '../../../components/ui';
import { useT } from '../../../i18n/store';
import '../../../i18n/settingsCatalogs';
import type { WorkspaceMemoryController } from './useWorkspaceMemory';

export function WorkspaceMemoryPanel({
  workspace,
  mapping,
  memory,
}: {
  workspace: Workspace;
  mapping: Workspace['verification'];
  memory: WorkspaceMemoryController;
}) {
  const { t } = useT();
  const {
    memoryByWorkspace,
    memoryBusyId,
    memoryEdits,
    memoryEntryEdits,
    loadMemory,
    openMemoryDraft,
    closeMemoryDraft,
    updateMemoryDraft,
    previewMemory,
    confirmMemoryApply,
    setMemoryConfirming,
    openEntryStaleEditor,
    closeEntryStaleEditor,
    updateEntryStaleReason,
    previewEntryStale,
    confirmEntryStaleApply,
    setEntryStaleConfirming,
  } = memory;

  return (
    <div className="workspace-memory-panel">
      <div className="workspace-verification-head">
        <span className="workspace-verification-title">{t('settings.projects.memory')}</span>
        <span className="chip chip--warn">{t('settings.projects.confirmedWrites')}</span>
        <button
          type="button"
          className="button button--small"
          disabled={memoryBusyId === workspace.id || mapping?.state !== 'verified'}
          onClick={() => void loadMemory(workspace)}
          title={mapping?.state === 'verified' ? 'Read verified Workspace memory' : 'Verify this Workspace first'}
        >
          {memoryBusyId === workspace.id ? <Spinner size={12} /> : 'Read memory'}
        </button>
      </div>
      {memoryByWorkspace[workspace.id] ? (
        <>
          <div className="workspace-memory-docs">
            {memoryByWorkspace[workspace.id]!.index.documents.map((document) => (
              <div key={document.relativePath} className="workspace-memory-doc">
                <code>{document.relativePath}</code>
                <span className={`chip ${document.status === 'present' ? 'chip--ok' : 'chip--warn'}`}>
                  {document.status}
                </span>
                {document.error ? <span className="muted">{document.error}</span> : null}
              </div>
            ))}
          </div>
          {memoryByWorkspace[workspace.id]!.index.entries.length > 0 ? (
            <div className="workspace-memory-entries">
              {memoryByWorkspace[workspace.id]!.index.entries.map((entry) => {
                const staleEdit = memoryEntryEdits[workspace.id];
                return (
                  <div key={entry.id} className="workspace-memory-entry">
                    <div className="workspace-memory-entry-head">
                      <strong>{entry.title}</strong>
                      <button
                        type="button"
                        className="button button--small"
                        disabled={mapping?.state !== 'verified' || staleEdit?.busy}
                        title={t('settings.projects.markStaleHint')}
                        onClick={() =>
                          openEntryStaleEditor(workspace.id, entry.id, entry.line)
                        }
                      >
                        <Archive size={12} aria-hidden="true" />
                        {t('settings.projects.markStale')}
                      </button>
                    </div>
                    <span>{entry.source} · {entry.date} · {entry.appliesTo}</span>
                    {entry.status === 'stale' ? (
                      <>
                        <span className="chip chip--warn">{t('settings.projects.stale')}</span>
                        {entry.staleReason ? (
                          <span className="workspace-memory-entry-reason">
                            {entry.staleReason}
                          </span>
                        ) : null}
                      </>
                    ) : null}
                    {staleEdit?.entryId === entry.id ? (
                      <div className="workspace-memory-entry-stale">
                        <label className="field">
                          <span className="field-label">{t('settings.projects.staleReason')}</span>
                          <input
                            type="text"
                            maxLength={500}
                            value={staleEdit.reason}
                            aria-label={t('settings.projects.staleReason')}
                            placeholder={t('settings.projects.staleReasonPlaceholder')}
                            onChange={(event) =>
                              updateEntryStaleReason(workspace.id, event.target.value)
                            }
                          />
                        </label>
                        <div className="workspace-memory-actions">
                          <button
                            type="button"
                            className="button button--small"
                            disabled={staleEdit.busy}
                            onClick={() => void previewEntryStale(workspace.id)}
                          >
                            {staleEdit.busy ? (
                              <Spinner size={12} />
                            ) : (
                              <FileDiff size={12} aria-hidden="true" />
                            )}
                            {t('settings.projects.reviewStaleDiff')}
                          </button>
                          <button
                            type="button"
                            className="button button--small"
                            onClick={() => closeEntryStaleEditor(workspace.id)}
                          >
                            <X size={12} aria-hidden="true" />
                            Close
                          </button>
                        </div>
                        {staleEdit.error ? <FieldError>{staleEdit.error}</FieldError> : null}
                        {staleEdit.preview ? (
                          <div className="workspace-memory-diff">
                            <div className="workspace-memory-diff-head">
                              <span className="chip chip--warn">
                                {t('settings.projects.writeBlockedUntilConfirmation')}
                              </span>
                              <span className="muted">
                                {staleEdit.preview.patch.changed
                                  ? `${staleEdit.preview.patch.changes.length} metadata line(s)`
                                  : t('settings.projects.staleUnchanged')}
                              </span>
                            </div>
                            {staleEdit.preview.diff.lines.map((line, index) => (
                              <div
                                key={`${index}-${line.kind}`}
                                className={`workspace-memory-diff-line workspace-memory-diff-line--${line.kind}`}
                              >
                                {line.text || '\u00a0'}
                              </div>
                            ))}
                            {staleEdit.preview.patch.changed ? (
                              staleEdit.confirming ? (
                                <div className="workspace-memory-confirm">
                                  <span>{t('settings.projects.staleConfirm')}</span>
                                  <button
                                    type="button"
                                    className="button button--small button--danger"
                                    disabled={staleEdit.busy}
                                    onClick={() =>
                                      void confirmEntryStaleApply(workspace.id, workspace)
                                    }
                                  >
                                    {staleEdit.busy ? (
                                      <Spinner size={12} />
                                    ) : (
                                      <Check size={12} aria-hidden="true" />
                                    )}
                                    {t('settings.projects.confirmStale')}
                                  </button>
                                  <button
                                    type="button"
                                    className="button button--small"
                                    onClick={() =>
                                      setEntryStaleConfirming(workspace.id, false)
                                    }
                                  >
                                    Cancel
                                  </button>
                                </div>
                              ) : (
                                <div className="workspace-memory-confirm">
                                  <span className="muted">
                                    Baseline {staleEdit.preview.baseline.state} · only this entry
                                    metadata will change
                                  </span>
                                  <button
                                    type="button"
                                    className="button button--small"
                                    onClick={() =>
                                      setEntryStaleConfirming(workspace.id, true)
                                    }
                                  >
                                    <Check size={12} aria-hidden="true" />
                                    Apply
                                  </button>
                                </div>
                              )
                            ) : (
                              <span className="muted">
                                {t('settings.projects.staleUnchanged')}
                              </span>
                            )}
                          </div>
                        ) : null}
                        {staleEdit.receipt ? (
                          <div className="workspace-memory-audit">
                            <span
                              className={`chip ${
                                staleEdit.receipt.applied ? 'chip--ok' : 'chip--warn'
                              }`}
                            >
                              {staleEdit.receipt.applied
                                ? t('settings.projects.staleApplied')
                                : t('settings.projects.staleUnchanged')}
                            </span>
                            <code>old {staleEdit.receipt.audit.oldHash}</code>
                            <code>new {staleEdit.receipt.audit.newHash}</code>
                            <span className="muted">
                              {staleEdit.receipt.audit.changedLines} line(s) ·{' '}
                              {staleEdit.receipt.audit.newBytes} bytes
                            </span>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : (
            <span className="muted">{t('settings.projects.noMemoryEntries')}</span>
          )}
          {memoryByWorkspace[workspace.id]!.index.diagnostics.length > 0 ? (
            <span className="muted">
              {memoryByWorkspace[workspace.id]!.index.diagnostics.length} diagnostic(s) excluded
              from memory
            </span>
          ) : null}
        </>
      ) : null}
      <div className="workspace-memory-actions">
        <button
          type="button"
          className="button button--small"
          disabled={mapping?.state !== 'verified'}
          title={
            mapping?.state === 'verified'
              ? 'Draft a PROJECT_MEMORY.md replacement and review its diff'
              : 'Verify this Workspace first'
          }
          onClick={() => openMemoryDraft(workspace.id)}
        >
          <Pencil size={12} aria-hidden="true" />
          Propose update
        </button>
        {memoryEdits[workspace.id] ? (
          <button
            type="button"
            className="button button--small"
            onClick={() => closeMemoryDraft(workspace.id)}
          >
            <X size={12} aria-hidden="true" />
            Close draft
          </button>
        ) : null}
      </div>
      {memoryEdits[workspace.id] ? (
        <div className="workspace-memory-draft">
          <label className="field">
            <span className="field-label">{t('settings.projects.proposedMemory')}</span>
            <textarea
              value={memoryEdits[workspace.id]!.content}
              aria-label={t('settings.projects.proposedMemory')}
              rows={8}
              maxLength={65536}
              placeholder="## Decision&#10;- source: docs/progress.md&#10;- date: 2026-12-02&#10;- applies-to: topic"
              onChange={(event) => updateMemoryDraft(workspace.id, event.target.value)}
            />
          </label>
          <div className="workspace-memory-actions">
            <button
              type="button"
              className="button button--small"
              disabled={
                memoryEdits[workspace.id]!.busy || !memoryEdits[workspace.id]!.content.trim()
              }
              onClick={() => void previewMemory(workspace.id)}
            >
              {memoryEdits[workspace.id]!.busy ? (
                <Spinner size={12} />
              ) : (
                <FileDiff size={12} aria-hidden="true" />
              )}
              Preview diff
            </button>
          </div>
          {memoryEdits[workspace.id]!.error ? (
            <FieldError>{memoryEdits[workspace.id]!.error}</FieldError>
          ) : null}
          {memoryEdits[workspace.id]!.preview ? (
            <div className="workspace-memory-diff">
              <div className="workspace-memory-diff-head">
                <span className="chip chip--warn">
                  {t('settings.projects.writeBlockedUntilConfirmation')}
                </span>
                <span className="muted">
                  {memoryEdits[workspace.id]!.preview!.diff.changed
                    ? `${memoryEdits[workspace.id]!.preview!.diff.lines.length} diff line(s)`
                    : 'No changes'}
                </span>
              </div>
              {memoryEdits[workspace.id]!.preview!.diff.lines.map((line, index) => (
                <div
                  key={`${index}-${line.kind}`}
                  className={`workspace-memory-diff-line workspace-memory-diff-line--${line.kind}`}
                >
                  {line.text || '\u00a0'}
                </div>
              ))}
              {memoryEdits[workspace.id]!.preview!.baseline.hash ? (
                memoryEdits[workspace.id]!.confirming ? (
                  <div className="workspace-memory-confirm">
                    <span>
                      Write this replacement to PROJECT_MEMORY.md now? It replaces the reviewed
                      file immediately and cannot be undone automatically.
                    </span>
                    <button
                      type="button"
                      className="button button--small button--danger"
                      disabled={memoryEdits[workspace.id]!.busy}
                      onClick={() => void confirmMemoryApply(workspace.id, workspace)}
                    >
                      {memoryEdits[workspace.id]!.busy ? (
                        <Spinner size={12} />
                      ) : (
                        <Check size={12} aria-hidden="true" />
                      )}
                      Confirm write
                    </button>
                    <button
                      type="button"
                      className="button button--small"
                      onClick={() => setMemoryConfirming(workspace.id, false)}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <div className="workspace-memory-confirm">
                    <span className="muted">
                      Baseline {memoryEdits[workspace.id]!.preview!.baseline.state} · only this
                      reviewed diff can be written
                    </span>
                    <button
                      type="button"
                      className="button button--small"
                      onClick={() => setMemoryConfirming(workspace.id, true)}
                    >
                      <Check size={12} aria-hidden="true" />
                      Apply
                    </button>
                  </div>
                )
              ) : (
                <span className="muted">
                  Baseline is unavailable for this document; resolve its state before applying.
                </span>
              )}
            </div>
          ) : null}
          {memoryEdits[workspace.id]!.receipt ? (
            <div className="workspace-memory-audit">
              <span className="chip chip--ok">{t('settings.projects.applied')}</span>
              <code>old {memoryEdits[workspace.id]!.receipt!.audit.oldHash ?? 'missing'}</code>
              <code>new {memoryEdits[workspace.id]!.receipt!.audit.newHash}</code>
              <span className="muted">
                {memoryEdits[workspace.id]!.receipt!.audit.entryCount} entry(s) ·{' '}
                {memoryEdits[workspace.id]!.receipt!.audit.newBytes} bytes
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
