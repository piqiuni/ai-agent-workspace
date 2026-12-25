import { useEffect, useState } from 'react';
import { useT } from '../../i18n/store';
import '../../i18n/recapCatalogs';
import { useRecapRollupT } from '../../i18n/recapRollupCatalogs';
import type {
  RecapDocumentRecord,
  RecapHostCoverage,
  RecapRevisionRecord,
  RecapRunRecord,
} from '../../lib/api/recap';
import { RecapMarkdown, type ParsedRecapSessionLink } from './recapMarkdown';
import { RecapDiscussButton } from './RecapDiscussButton';

export interface RecapDocumentPaneProps {
  document: RecapDocumentRecord;
  revisions: RecapRevisionRecord[];
  latestRun?: RecapRunRecord | null;
  savingNotes?: boolean;
  notesMessage?: string | null;
  notesError?: string | null;
  onSaveNotes: (notesMarkdown: string) => void | Promise<void>;
  onOpenSessionLink: (link: ParsedRecapSessionLink) => void;
  onDiscussInChat?: () => void;
  defaultRevisionsOpen?: boolean;
}

export function RecapDocumentPane({
  document: doc,
  revisions,
  latestRun = null,
  savingNotes = false,
  notesMessage = null,
  notesError = null,
  onSaveNotes,
  onOpenSessionLink,
  onDiscussInChat,
  defaultRevisionsOpen = false,
}: RecapDocumentPaneProps) {
  const { t } = useT();
  const { t: tr } = useRecapRollupT();
  const [notesDraft, setNotesDraft] = useState(doc.notesMarkdown);
  const [revisionsOpen, setRevisionsOpen] = useState(defaultRevisionsOpen);
  const [expandedDiffId, setExpandedDiffId] = useState<string | null>(null);

  useEffect(() => {
    setNotesDraft(doc.notesMarkdown);
  }, [doc.periodKind, doc.periodKey, doc.notesMarkdown]);

  const statusLabel = (status: RecapHostCoverage['status']): string => {
    if (status === 'collected') return t('recap.scope.statusCollected');
    if (status === 'offline') return t('recap.scope.statusOffline');
    if (status === 'error') return t('recap.scope.statusError');
    return t('recap.scope.statusExcluded');
  };

  const docStatusLabel = (): string => {
    if (doc.status === 'partial') return t('recap.view.statusPartial');
    if (doc.status === 'empty') return t('recap.view.statusEmpty');
    return t('recap.view.statusReady');
  };

  const reasonLabel = (reason: string): string => {
    if (reason === 'notes_updated') return t('recap.doc.revisionReasonNotes');
    if (reason === 'regenerate') return t('recap.doc.revisionReasonRegenerate');
    if (reason === 'backfill') return tr('recap.rollup.revisionReasonBackfill');
    return t('recap.doc.revisionReasonGenerate');
  };

  return (
    <div className="recap-doc-pane" data-recap-document-pane="true">
      <section className="recap-card">
        <div className="recap-card-header">
          <h3 className="recap-card-title">{t('recap.doc.coverageHeading')}</h3>
          <div className="recap-meta-row">
            <span className={`recap-scope-badge recap-scope-badge--${doc.status === 'ready' ? 'collected' : doc.status === 'partial' ? 'offline' : 'excluded'}`}>
              {docStatusLabel()}
            </span>
            <span className="recap-scope-badge recap-scope-badge--excluded">
              {t('recap.doc.executorBadge', { provider: doc.executor.provider })}
            </span>
            <span className="recap-scope-badge recap-scope-badge--excluded">
              {t('recap.doc.revisionBadge', { rev: doc.revision })}
            </span>
            {latestRun ? (
              <span className="recap-scope-muted">
                {t('recap.doc.cacheBadge', { hits: latestRun.cacheHits, misses: latestRun.cacheMisses })}
              </span>
            ) : null}
            <RecapDiscussButton
              periodKind={doc.periodKind}
              periodKey={doc.periodKey}
              timeZone={doc.timeZone}
              cutoverHour={doc.cutoverHour}
              onDiscussInChat={onDiscussInChat}
            />
          </div>
        </div>
        <div className="recap-scope-muted">
          {t('recap.scope.windowMeta', {
            start: doc.coverage.windowStartIso,
            end: doc.coverage.windowEndIso,
            hours: doc.coverage.durationHours,
          })}
        </div>
        <div className="recap-meta-row" data-recap-coverage-capsules="true">
          {doc.coverage.hostCoverage.map((entry) => (
            <span
              key={entry.hostId}
              className={`recap-scope-badge recap-scope-badge--${entry.status}`}
              data-recap-host-capsule={entry.hostId}
              data-recap-host-status={entry.status}
              title={entry.error || entry.reason || undefined}
            >
              {entry.hostName} · {statusLabel(entry.status)} · {t('recap.scope.hostCount', { count: entry.sessionCount })}
            </span>
          ))}
        </div>
        {doc.coverage.childPeriods && doc.coverage.childPeriods.length > 0 ? (
          <div className="recap-meta-row" data-recap-child-sources="true">
            <span className="recap-scope-label">
              {tr('recap.rollup.childSourcesLabel', { count: doc.coverage.childPeriods.length })}
            </span>
            <span className="recap-scope-muted">{doc.coverage.childPeriods.join(', ')}</span>
          </div>
        ) : null}
        {doc.coverage.missingChildPeriods && doc.coverage.missingChildPeriods.length > 0 ? (
          <div className="recap-meta-row" data-recap-missing-children="true">
            <span className="recap-scope-label">
              {tr('recap.rollup.missingChildrenLabel', { count: doc.coverage.missingChildPeriods.length })}
            </span>
            <span className="recap-scope-badge recap-scope-badge--offline">
              {doc.coverage.missingChildPeriods.join(', ')}
            </span>
          </div>
        ) : null}
        {doc.coverage.warnings.length > 0 ? (
          <div className="recap-scope-section">
            <span className="recap-scope-label">{t('recap.doc.warningsHeading')}</span>
            <ul className="recap-scope-list">
              {doc.coverage.warnings.map((w, idx) => (
                <li key={`${idx}-${w.slice(0, 12)}`} className="recap-scope-muted">{w}</li>
              ))}
            </ul>
          </div>
        ) : null}
      </section>

      <section className="recap-card" data-recap-generated-region="true">
        <div className="recap-card-header">
          <h3 className="recap-card-title">{t('recap.doc.generatedHeading')}</h3>
          <span className="recap-scope-muted">{t('recap.doc.generatedHint')}</span>
        </div>
        <RecapMarkdown
          source={doc.generatedMarkdown}
          onOpenSessionLink={onOpenSessionLink}
          jumpTitle={(label) => t('recap.view.jumpToSession', { label })}
        />
      </section>

      <section className="recap-card" data-recap-notes-region="true">
        <div className="recap-card-header">
          <h3 className="recap-card-title">{t('recap.doc.notesHeading')}</h3>
          <span className="recap-scope-muted">{t('recap.doc.notesHint')}</span>
        </div>
        <textarea
          className="recap-notes-textarea"
          data-recap-notes-input="true"
          aria-label={t('recap.doc.notesHeading')}
          placeholder={t('recap.doc.notesPlaceholder')}
          value={notesDraft}
          onChange={(e) => setNotesDraft(e.target.value)}
        />
        <div className="recap-meta-row">
          <button
            type="button"
            className="recap-btn recap-btn--primary"
            data-recap-notes-save="true"
            disabled={savingNotes}
            onClick={() => void onSaveNotes(notesDraft)}
          >
            {savingNotes ? t('recap.doc.notesSaving') : t('recap.doc.notesSave')}
          </button>
          {notesMessage ? <span className="recap-scope-muted">{notesMessage}</span> : null}
          {notesError ? <span className="recap-scope-error" role="alert">{notesError}</span> : null}
        </div>
      </section>

      <section className="recap-card" data-recap-revisions-region="true">
        <div className="recap-card-header">
          <h3 className="recap-card-title">
            {t('recap.doc.revisionsHeading', { count: revisions.length })}
          </h3>
          <button
            type="button"
            className="recap-btn"
            data-recap-revisions-toggle="true"
            aria-expanded={revisionsOpen}
            onClick={() => setRevisionsOpen((open) => !open)}
          >
            {revisionsOpen ? t('recap.doc.revisionsHide') : t('recap.doc.revisionsShow')}
          </button>
        </div>

        {revisionsOpen ? (
          revisions.length === 0 ? (
            <span className="recap-scope-muted">{t('recap.doc.revisionsEmpty')}</span>
          ) : (
            <div className="recap-scope-list">
              {revisions.map((rev) => {
                const diffOpen = expandedDiffId === rev.id;
                return (
                  <div key={rev.id} className="recap-revision-item" data-recap-revision={rev.revision}>
                    <div className="recap-card-header">
                      <div className="recap-meta-row">
                        <strong>{t('recap.doc.revisionBadge', { rev: rev.revision })}</strong>
                        <span className="recap-scope-muted">{reasonLabel(rev.reason)}</span>
                        <span className="recap-scope-badge recap-scope-badge--excluded">
                          {t('recap.doc.diffStats', { added: rev.diff.added, removed: rev.diff.removed })}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="recap-btn"
                        data-recap-diff-toggle={rev.revision}
                        aria-expanded={diffOpen}
                        onClick={() => setExpandedDiffId(diffOpen ? null : rev.id)}
                      >
                        {diffOpen ? t('recap.doc.diffHide') : t('recap.doc.diffShow')}
                      </button>
                    </div>
                    {diffOpen ? (
                      <div className="recap-diff" data-recap-diff-view={rev.revision}>
                        {rev.diff.lines.map((line, idx) => (
                          <div
                            key={`${idx}-${line.type}`}
                            className={`recap-diff-line${line.type === 'add' ? ' recap-diff-line--add' : line.type === 'remove' ? ' recap-diff-line--remove' : ''}`}
                          >
                            <span>{line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' '}</span>
                            <span>{line.text}</span>
                          </div>
                        ))}
                        {rev.diff.truncated ? (
                          <div className="recap-scope-muted">{t('recap.doc.diffTruncated')}</div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )
        ) : null}
      </section>
    </div>
  );
}
