import { useMemo } from 'react';
import { BookOpen, Search } from 'lucide-react';
import type { MemoryIndexResponse } from '../../lib/api';
import { useT } from '../../i18n/store';

export interface OrchestrateMemoryCardProps {
  memoryIndex: MemoryIndexResponse | null;
  memoryQuery: string;
  memoryError: string;
  onQueryChange: (next: string) => void;
  onRefresh: (query: string) => void;
  onOpenSettings: () => void;
}

export function OrchestrateMemoryCard({
  memoryIndex,
  memoryQuery,
  memoryError,
  onQueryChange,
  onRefresh,
  onOpenSettings,
}: OrchestrateMemoryCardProps) {
  const { t } = useT();

  const memoryDiag = useMemo(() => {
    if (!memoryIndex) return null;
    let missingDoc = 0;
    let skippedUnverified = 0;
    let errors = 0;
    for (const src of memoryIndex.sources) {
      if (src.status === 'skipped') skippedUnverified += 1;
      else if (src.status === 'error' || src.document?.status === 'error') errors += 1;
      else if (src.document?.status === 'missing' || src.status === 'empty') missingDoc += 1;
    }
    return {
      scanned: memoryIndex.totals.workspacesScanned,
      missingDoc,
      skippedUnverified,
      errors,
    };
  }, [memoryIndex]);

  return (
    <section className="canvas-card" aria-label={t('shell.orchestrate.section.memory')}>
      <header className="canvas-card__head">
        <div className="canvas-card__title-group">
          <BookOpen size={14} aria-hidden="true" />
          <h2 className="canvas-card__title">{t('shell.orchestrate.section.memory')}</h2>
        </div>
        <div className="canvas-card__actions">
          {memoryIndex ? (
            <span className="canvas-chip">
              {t('shell.orchestrate.memory.stats', {
                scanned: memoryIndex.totals.workspacesScanned,
                matched: memoryIndex.totals.entriesMatched,
              })}
            </span>
          ) : null}
          <button
            type="button"
            className="button button--small button--ghost"
            onClick={onOpenSettings}
          >
            {t('shell.orchestrate.memory.manageInSettings')}
          </button>
        </div>
      </header>

      <p className="canvas-note">{t('shell.orchestrate.memory.intro')}</p>

      <form
        className="canvas-search"
        onSubmit={(event) => {
          event.preventDefault();
          onRefresh(memoryQuery);
        }}
      >
        <input
          type="search"
          value={memoryQuery}
          placeholder={t('shell.orchestrate.memory.searchPlaceholder')}
          aria-label={t('shell.orchestrate.memory.searchLabel')}
          onChange={(event) => onQueryChange(event.target.value)}
        />
        <button type="submit" className="button button--small" data-testid="orchestrate-memory-search-btn">
          <Search size={12} aria-hidden="true" />
          <span>{t('shell.orchestrate.memory.searchAction')}</span>
        </button>
      </form>

      {memoryError ? <div className="field-error">{memoryError}</div> : null}

      {!memoryIndex || memoryIndex.entries.length === 0 ? (
        <div className="orchestrate-memory-empty" data-testid="orchestrate-memory-empty">
          <p className="canvas-note">{t('shell.orchestrate.memory.empty')}</p>
          <p className="canvas-note">{t('shell.orchestrate.memory.emptyGuide')}</p>
          {memoryDiag && (memoryDiag.errors > 0 || memoryDiag.skippedUnverified > 0) ? (
            <p className="canvas-note" data-testid="orchestrate-memory-diag">
              {t('shell.orchestrate.memory.diagSummary', memoryDiag)}
            </p>
          ) : null}
        </div>
      ) : (
        <div className="canvas-list">
          {memoryIndex.entries.slice(0, 8).map((entry) => {
            const sourceFile = (entry as { sourceFile?: string }).sourceFile ?? 'PROJECT_MEMORY.md';
            return (
              <article className="canvas-row" key={`${entry.workspaceId}:${entry.id}`}>
                <div className="canvas-row__main">
                  <div className="canvas-row__head">
                    <span className="canvas-row__title">{entry.title}</span>
                    <span className="canvas-chip" data-memory-source-file={sourceFile}>
                      {sourceFile}
                    </span>
                    <span
                      className={`canvas-chip${
                        entry.status === 'active' ? ' canvas-chip--ok' : ' canvas-chip--warn'
                      }`}
                    >
                      {entry.status === 'active'
                        ? t('shell.orchestrate.memory.statusActive')
                        : t('shell.orchestrate.memory.statusStale')}
                    </span>
                  </div>
                  <p className="canvas-row__meta">
                    {entry.hostName} · {entry.appliesTo || entry.source}
                  </p>
                  {entry.summary ? <p className="canvas-row__meta">{entry.summary}</p> : null}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
