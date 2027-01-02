import { memo, useMemo, useState } from 'react';
import { ChevronRight, FileDiff, X } from 'lucide-react';
import type {
  AcpUsage,
  ApprovalDecision,
  ApprovalEvent,
  Host,
  MediaRef,
  SessionSummary,
  UsageTrustedTpsMetrics,
} from '../lib/api';
import { basename } from '../lib/format';
import { mediaTabIdOf } from '../lib/mediaTabs';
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
import { RightFileTabsPane } from './RightFileTabsPane';
import { SessionRelationSection } from './worker/SessionRelationSection';
import { SessionUsageInspectorCard } from './SessionUsageInspectorCard';

export function ArtifactPanel({
  session,
  structure,
  store,
  approvals,
  approvalBusyId,
  onApprovalDecision,
  onClose,
  hostId,
  hostKind = null,
  preview,
  onClearPreview,
  onOpenMedia,
  openMediaTabs,
  activeMediaTabId,
  fileOpenError = '',
  onDismissFileOpenError,
  onSelectMediaTab,
  onCloseMediaTab,
  onCloseOtherMediaTabs,
  onRevealFile,
  onOpenDefault,
  onCopyPath,
  onDownloadFile,
  onOpenSession,
  onOpenUsage,
  liveUsage = null,
  trustedTps = null,
}: {
  session: SessionSummary | null;
  structure: TurnView[];
  store: TranscriptStore;
  approvals: ApprovalEvent[];
  approvalBusyId: string | null;
  onApprovalDecision: (approval: ApprovalEvent, decision: ApprovalDecision) => void;
  onClose: () => void;
  hostId: string | null;
  hostKind?: Host['kind'] | null;
  preview: MediaRef | null;
  onClearPreview: () => void;
  onOpenMedia: (media: MediaRef) => void;
  openMediaTabs?: MediaRef[];
  activeMediaTabId?: string | null;
  fileOpenError?: string;
  onDismissFileOpenError?: () => void;
  onSelectMediaTab?: (tabId: string) => void;
  onCloseMediaTab?: (tabId: string) => void;
  onCloseOtherMediaTabs?: (keepTabId: string) => void;
  onRevealFile?: (tab: MediaRef) => void;
  onOpenDefault?: (tab: MediaRef) => void;
  onCopyPath?: (tab: MediaRef) => void;
  onDownloadFile?: (tab: MediaRef) => void;
  onOpenSession?: (hostId: string, sessionId: string) => void;
  onOpenUsage?: () => void;
  liveUsage?: AcpUsage | null;
  trustedTps?: UsageTrustedTpsMetrics | null;
}) {
  const { t } = useT();

  const effectiveTabs =
    openMediaTabs !== undefined ? openMediaTabs : preview ? [preview] : [];
  const effectiveActiveTabId =
    activeMediaTabId !== undefined
      ? activeMediaTabId
      : preview
        ? mediaTabIdOf(preview)
        : null;

  const safeApprovals = Array.isArray(approvals) ? approvals : [];
  const { media, files } = useMemo(() => {
    const safeStructure = Array.isArray(structure) ? structure : [];
    const nextMedia: MediaRef[] = [];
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
          nextMedia.push(entry);
        }
      }
    }

    return {
      media: nextMedia,
      files: [...fileDiffs].map(([path, diff]) => ({ path, diff })),
    };
  }, [structure, store]);

  const count = safeApprovals.length + media.length + files.length;

  return (
    <aside
      className="artifact-panel"
      aria-label={t('console.artifact.title')}
      data-host-id={hostId ?? undefined}
      data-session-cwd={session?.cwd ?? undefined}
    >
      <header className="artifact-head">
        <div className="artifact-title">
          <span>{t('console.artifact.title')}</span>
          {count > 0 ? <span className="artifact-count">{count}</span> : null}
        </div>
        <IconButton icon={X} label={t('console.artifact.close')} onClick={onClose} />
      </header>

      <div className="artifact-scroll">
        <RightFileTabsPane
          tabs={effectiveTabs}
          activeTabId={effectiveActiveTabId}
          hostId={hostId}
          hostKind={hostKind}
          sessionCwd={session?.cwd ?? null}
          openError={fileOpenError}
          onDismissOpenError={onDismissFileOpenError}
          onSelectTab={onSelectMediaTab ?? (() => {})}
          onCloseTab={onCloseMediaTab ?? (() => onClearPreview())}
          onCloseOtherTabs={onCloseOtherTabsFallback(onCloseOtherMediaTabs)}
          onRevealFile={onRevealFile}
          onOpenDefault={onOpenDefault}
          onCopyPath={onCopyPath}
          onDownloadFile={onDownloadFile}
        />

        {session ? (
          <div className="artifact-session">
            <div className="artifact-session-title" title={session.title || undefined}>
              {session.title || t('console.title.untitledSession')}
            </div>
            <div className="artifact-session-meta">
              <AgentProviderBadge session={session} compact />
              {session.model ? <span title={session.model}>{session.model}</span> : null}
              {session.cwd ? <span title={session.cwd}>{basename(session.cwd)}</span> : null}
            </div>
          </div>
        ) : null}

        {session && hostId ? (
          <SessionUsageInspectorCard
            hostId={hostId}
            sessionId={session.id}
            session={session}
            liveUsage={liveUsage}
            clientTrustedTps={trustedTps}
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

        {count === 0 && effectiveTabs.length === 0 && !fileOpenError ? (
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
                    <ArtifactDiffFile
                      file={file}
                      sessionCwd={session?.cwd ?? null}
                      key={`${file.path}-${index}`}
                    />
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

export function formatArtifactDisplayPath(
  filePath: string,
  sessionCwd?: string | null,
): string {
  const normFile = filePath.replace(/\\/g, '/');
  const normCwd = (sessionCwd ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (normCwd && (normFile === normCwd || normFile.startsWith(`${normCwd}/`))) {
    const rel = normFile.slice(normCwd.length).replace(/^\/+/, '');
    if (rel) return rel;
  }
  const parts = normFile.split('/').filter(Boolean);
  if (parts.length <= 2) return filePath;
  return `…/${parts.slice(-2).join('/')}`;
}

const ArtifactDiffFile = memo(function ArtifactDiffFile({
  file,
  sessionCwd,
}: {
  file: { path: string; diff: string };
  sessionCwd?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const lines = useMemo(
    () => (open ? file.diff.split('\n') : null),
    [open, file.diff],
  );
  const displayPath = formatArtifactDisplayPath(file.path, sessionCwd);

  return (
    <details
      className="artifact-file"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary data-local-path={file.path}>
        <FileDiff size={13} aria-hidden="true" />
        <ChevronRight size={12} aria-hidden="true" className="summary-chevron" />
        <span className="file-path" title={file.path}>{displayPath}</span>
      </summary>
      {lines !== null ? (
        <pre className="diff-block">
          {lines.map((line, lineIndex) => (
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
      ) : null}
    </details>
  );
});

function onCloseOtherTabsFallback(
  handler?: (keepTabId: string) => void,
): (keepTabId: string) => void {
  return handler ?? (() => {});
}
