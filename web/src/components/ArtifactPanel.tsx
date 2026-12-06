import { ChevronRight, FileDiff, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type {
  ApprovalDecision,
  ApprovalEvent,
  MediaRef,
  SessionSummary,
} from '../lib/api';
import { api } from '../lib/api';
import { basename, formatBytes } from '../lib/format';
import type { TranscriptStore, TurnView } from '../lib/transcriptStore';
import {
  ApprovalRow,
  MediaGallery,
  collectMedia,
  readFileChanges,
} from './TranscriptItem';
import { EmptyState, IconButton } from './ui';
import { useT } from '../i18n/store';
import { AgentProviderBadge } from './AgentProviderBadge';
import { SessionRelationSection } from './worker/SessionRelationSection';
import { SessionUsageInspectorCard } from './SessionUsageInspectorCard';

const TEXTUAL =
  /\.(txt|md|markdown|json|jsonl|log|py|ts|tsx|js|jsx|css|html|sh|ps1|yml|yaml|toml|ini|cfg|csv|tsv|xml|sql|go|rs|c|cc|cpp|h|hpp|java|rb|php|env)$/i;

export function ArtifactPanel({
  session,
  structure,
  store,
  approvals,
  approvalBusyId,
  onApprovalDecision,
  onClose,
  hostId,
  preview,
  onClearPreview,
  onOpenMedia,
  onOpenSession,
  onOpenUsage,
}: {
  session: SessionSummary | null;
  structure: TurnView[];
  store: TranscriptStore;
  approvals: ApprovalEvent[];
  approvalBusyId: string | null;
  onApprovalDecision: (approval: ApprovalEvent, decision: ApprovalDecision) => void;
  onClose: () => void;
  hostId: string | null;
  preview: MediaRef | null;
  onClearPreview: () => void;
  onOpenMedia: (media: MediaRef) => void;
  onOpenSession?: (hostId: string, sessionId: string) => void;
  onOpenUsage?: () => void;
}) {
  const { t } = useT();
  const [text, setText] = useState('');
  const [textError, setTextError] = useState('');

  useEffect(() => {
    const textual = TEXTUAL.test(preview?.name ?? preview?.path ?? '');
    if (
      !preview ||
      preview.kind !== 'file' ||
      !hostId ||
      !textual
    ) {
      setText('');
      setTextError('');
      return;
    }
    let active = true;
    setText('');
    setTextError('');
    const read = preview.media
      ? api.fileText(hostId, preview.media)
      : api.legacyFileText(hostId, preview.path ?? '', session?.cwd);
    void read
      .then((result) => {
        if (active) setText(result.text);
      })
      .catch((cause: unknown) => {
        if (active) {
          setTextError(cause instanceof Error ? cause.message : t('console.error.openFile'));
        }
      });
    return () => {
      active = false;
    };
  }, [preview, hostId, session?.cwd]);

  const safeStructure = Array.isArray(structure) ? structure : [];
  const safeApprovals = Array.isArray(approvals) ? approvals : [];
  const media: MediaRef[] = [];
  const fileDiffs = new Map<string, string>();
  const seenMedia = new Set<string>();

  for (const turn of safeStructure) {
    const itemIds = Array.isArray(turn?.itemIds) ? turn.itemIds : [];
    for (const itemId of itemIds) {
      const item = store?.getItem?.(itemId);
      if (!item) continue;
      const normalized = String(item.type ?? '').toLowerCase().replace(/[_\s-]/g, '');
      if (normalized === 'filechange') {
        for (const file of readFileChanges(item)) {
          const previous = fileDiffs.get(file.path);
          fileDiffs.set(
            file.path,
            previous ? `${previous}\n${file.diff}` : file.diff,
          );
        }
      }
      for (const entry of collectMedia(item)) {
        if (seenMedia.has(entry.url)) continue;
        seenMedia.add(entry.url);
        media.push(entry);
      }
    }
  }

  const files = [...fileDiffs].map(([path, diff]) => ({ path, diff }));
  const count = safeApprovals.length + media.length + files.length;

  return (
    <aside className="artifact-panel" aria-label={t('console.artifact.title')}>
      <header className="artifact-head">
        <div className="artifact-title">
          <span>{t('console.artifact.title')}</span>
          {count > 0 ? <span className="artifact-count">{count}</span> : null}
        </div>
        <IconButton icon={X} label={t('console.artifact.close')} onClick={onClose} />
      </header>

      <div className="artifact-scroll">
        {preview ? (
          <section className="artifact-preview">
            <header className="artifact-preview-head">
              <span className="artifact-preview-name">{preview.name ?? basename(preview.path ?? '')}</span>
              <IconButton
                icon={X}
                label={t('console.artifact.closePreview')}
                onClick={onClearPreview}
              />
            </header>
            <div className="artifact-preview-body">
              {preview.kind === 'image' ? (
                <img
                  className="artifact-preview-image"
                  src={preview.url}
                  alt={preview.name ?? t('console.artifact.file')}
                />
              ) : preview.kind === 'video' ? (
                <video className="artifact-preview-video" controls preload="metadata" src={preview.url} />
              ) : preview.kind === 'audio' ? (
                <audio className="artifact-preview-audio" controls preload="metadata" src={preview.url} />
              ) : preview.kind === 'file' && TEXTUAL.test(preview.name ?? preview.path ?? '') ? (
                textError ? (
                <div className="artifact-preview-error">{textError}</div>
                ) : (
                <pre className="artifact-preview-text">
                  {text || t('console.artifact.loadingFile')}
                </pre>
                )
              ) : (
                <div className="artifact-preview-binary">
                  {t('console.artifact.noInlinePreview')}
                </div>
              )}
            </div>
            <footer className="artifact-preview-foot">
              <span className="artifact-preview-path" title={preview.name ?? preview.path}>
                {preview.name ?? preview.path ?? preview.url}
              </span>
              {preview.kind !== 'file' || !TEXTUAL.test(preview.name ?? preview.path ?? '') ? (
                <a
                  className="media-open"
                  href={preview.url}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  {t('console.artifact.openOriginal')}
                </a>
              ) : (
                <span className="media-size">{formatBytes(preview.bytes)}</span>
              )}
            </footer>
          </section>
        ) : null}

        {session ? (
          <div className="artifact-session">
            <div className="artifact-session-title">
              {session.title || t('console.title.untitledSession')}
            </div>
            <div className="artifact-session-meta">
              <AgentProviderBadge session={session} compact />
              {session.model ? <span>{session.model}</span> : null}
              {session.cwd ? <span title={session.cwd}>{basename(session.cwd)}</span> : null}
            </div>
          </div>
        ) : null}

        {session && hostId ? (
          <SessionUsageInspectorCard
            hostId={hostId}
            sessionId={session.id}
            session={session}
            onOpenUsage={onOpenUsage}
          />
        ) : null}

        {session?.identityKey ? (
          <SessionRelationSection
            identityKey={session.identityKey}
            delegationCount={session.delegationCount ?? 0}
            onOpenSession={onOpenSession}
          />
        ) : null}

        {count === 0 ? (
          <EmptyState>{t('console.artifact.empty')}</EmptyState>
        ) : (
          <>
            {safeApprovals.length > 0 ? (
              <section className="artifact-section">
                <h3 className="artifact-section-title">{t('console.artifact.approvals')}</h3>
                {safeApprovals.map((approval) => (
                  <ApprovalRow
                    key={approval.approvalId}
                    approval={approval}
                    busy={approvalBusyId === approval.approvalId}
                    onDecision={(decision) => onApprovalDecision(approval, decision)}
                  />
                ))}
              </section>
            ) : null}

            {media.length > 0 ? (
              <section className="artifact-section">
                <h3 className="artifact-section-title">{t('console.artifact.media')}</h3>
                <MediaGallery media={media} onOpen={onOpenMedia} />
              </section>
            ) : null}

            {files.length > 0 ? (
              <section className="artifact-section">
                <h3 className="artifact-section-title">{t('console.artifact.changes')}</h3>
                <div className="artifact-files">
                  {files.map((file, index) => (
                    <details className="artifact-file" key={`${file.path}-${index}`}>
                      <summary>
                        <FileDiff size={13} aria-hidden="true" />
                        <ChevronRight size={12} aria-hidden="true" className="summary-chevron" />
                        <span className="file-path">{file.path}</span>
                      </summary>
                      <pre className="diff-block">
                        {file.diff.split('\n').map((line, lineIndex) => (
                          <span
                            className={
                              line.startsWith('+') && !line.startsWith('+++')
                                ? 'diff-line diff-line--add'
                                : line.startsWith('-') && !line.startsWith('---')
                                  ? 'diff-line diff-line--del'
                                  : 'diff-line'
                            }
                            key={lineIndex}
                          >
                            {line || ' '}
                            {'\n'}
                          </span>
                        ))}
                      </pre>
                    </details>
                  ))}
                </div>
              </section>
            ) : null}
          </>
        )}
      </div>
    </aside>
  );
}
