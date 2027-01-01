import * as React from 'react';
import { FileText, Folder, MessageSquare, X } from 'lucide-react';
import { useT } from '../../i18n/store';
import { mentionChipView, mentionProviderLabel } from '../../lib/mentions';
import { aggregateCitationChipView } from './AggregateMentionHelpers';
import { AutomationMentionChips, type AutomationContextChip } from './AutomationMentionChips';
import type { CitationDraft } from './ComposerPickers';

export interface WorkspaceMentionDraft {
  path: string;
  kind: 'file' | 'dir';
  name: string;
  root?: string | null;
}

export function stripMentionTokenFromText(text: string, start: number, end: number): string {
  const before = text.slice(0, start);
  const after = text.slice(end);
  if (before.endsWith(' ') && after.startsWith(' ')) {
    return `${before}${after.slice(1)}`;
  }
  return `${before}${after}`;
}

export function buildComposerMessageContext(options: {
  citationSnapshotIds?: readonly string[];
  workspaceMentions?: readonly WorkspaceMentionDraft[];
  projectSelection?: { projectId: string; selectionId: string };
}): {
  citationSnapshotIds?: string[];
  workspaceMentions?: Array<{ path: string; kind: 'file' | 'dir' }>;
  projectSelection?: { projectId: string; selectionId: string };
} | undefined {
  const citationSnapshotIds = options.citationSnapshotIds?.filter(Boolean) ?? [];
  const workspaceMentions = options.workspaceMentions?.map((item) => ({
    path: item.path,
    kind: item.kind,
  })) ?? [];
  if (citationSnapshotIds.length === 0 && workspaceMentions.length === 0 && !options.projectSelection) {
    return undefined;
  }
  return {
    ...(citationSnapshotIds.length > 0 ? { citationSnapshotIds } : {}),
    ...(workspaceMentions.length > 0 ? { workspaceMentions } : {}),
    ...(options.projectSelection ? { projectSelection: options.projectSelection } : {}),
  };
}

export function truncateChipTitle(title: string, maxChars = 19): string {
  const cleaned = title.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars).trimEnd()}…`;
}

/** Keep the tail of a long path: `a/b/c/src/main.c` -> `…/src/main.c`. */
export function truncatePathTail(rawPath: string, maxChars = 28): string {
  const norm = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (norm.length <= maxChars) return norm;
  const parts = norm.split('/').filter(Boolean);
  let tail = parts.pop() ?? norm;
  while (parts.length > 0) {
    const next = `${parts[parts.length - 1]}/${tail}`;
    if (next.length + 2 > maxChars) break;
    tail = next;
    parts.pop();
  }
  if (tail.length + 2 > maxChars) return `…${tail.slice(tail.length - (maxChars - 1))}`;
  return parts.length > 0 ? `…/${tail}` : tail;
}

/** Returns the last chip to remove on Backspace in an empty composer. */
export function pickLastRemovableChip(options: {
  workspaceMentions?: readonly WorkspaceMentionDraft[];
  citations?: readonly CitationDraft[];
}): { type: 'workspace'; path: string; kind: 'file' | 'dir' } | { type: 'citation'; identityKey: string } | null {
  const cites = options.citations ?? [];
  if (cites.length > 0) return { type: 'citation', identityKey: cites[cites.length - 1]!.identityKey };
  const ws = options.workspaceMentions ?? [];
  if (ws.length > 0) {
    const last = ws[ws.length - 1]!;
    return { type: 'workspace', path: last.path, kind: last.kind };
  }
  return null;
}

function handleChipBarKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
  const bar = event.currentTarget;
  const chips = Array.from(bar.querySelectorAll<HTMLElement>('.composer-mention-chip'));
  if (chips.length === 0) return;
  const active = chips.findIndex((chip) => chip === document.activeElement || chip.contains(document.activeElement));
  const focusAt = (index: number) => {
    event.preventDefault();
    chips[(index + chips.length) % chips.length]?.focus();
  };
  switch (event.key) {
    case 'ArrowRight':
    case 'ArrowDown':
      focusAt(active + 1);
      break;
    case 'ArrowLeft':
    case 'ArrowUp':
      focusAt(active <= 0 ? chips.length - 1 : active - 1);
      break;
    case 'Backspace':
    case 'Delete':
    case 'Enter':
      if (active >= 0) {
        event.preventDefault();
        const remove = chips[active]!.querySelector<HTMLButtonElement>('.composer-mention-chip__remove');
        const nextTarget = chips[active + 1] ?? chips[active - 1];
        if (event.key !== 'Enter') {
          remove?.click();
          nextTarget?.focus();
        }
      }
      break;
    case 'Escape': {
      event.preventDefault();
      const field = bar.parentElement?.querySelector<HTMLElement>('textarea');
      field?.focus();
      break;
    }
    default:
  }
}

export interface ComposerMentionChipBarProps {
  citations?: readonly CitationDraft[];
  workspaceMentions?: readonly WorkspaceMentionDraft[];
  automationChips?: readonly AutomationContextChip[];
  onRemoveCitation?: (identityKey: string) => void;
  onRemoveWorkspaceMention?: (path: string, kind: 'file' | 'dir') => void;
  onRemoveAutomationChip?: (token: string) => void;
}

/**
 * Compact abbreviated mention chip bar rendered INSIDE `.composer` /
 * `.quick-compose__editor` directly above `<textarea>`.
 */
export function ComposerMentionChipBar({
  citations = [],
  workspaceMentions = [],
  automationChips = [],
  onRemoveCitation = () => {},
  onRemoveWorkspaceMention = () => {},
  onRemoveAutomationChip = () => {},
}: ComposerMentionChipBarProps) {
  const { t } = useT();
  if (citations.length === 0 && workspaceMentions.length === 0 && automationChips.length === 0) {
    return null;
  }

  return (
    <div
      className="composer-mention-chip-bar"
      data-testid="composer-mention-chip-bar"
      role="list"
      onKeyDown={handleChipBarKeyDown}
    >
      {workspaceMentions.map((item) => {
        const isDir = item.kind === 'dir';
        const fullName = isDir ? `${item.name.replace(/\/+$/, '')}/` : item.name;
        const displayName = item.path.includes('/') || item.path.includes('\\')
          ? `${truncatePathTail(item.path)}${isDir ? '/' : ''}`
          : fullName;
        const tooltip = isDir ? `${item.path.replace(/\/+$/, '')}/` : item.path;
        return (
          <span
            key={`${item.kind}:${item.path}`}
            className="composer-mention-chip"
            data-mention-chip-kind={isDir ? 'folder' : 'file'}
            data-mention-path={item.path}
            title={tooltip}
            role="listitem"
            tabIndex={0}
          >
            {isDir ? (
              <Folder size={11} className="composer-mention-chip__icon" aria-hidden="true" />
            ) : (
              <FileText size={11} className="composer-mention-chip__icon" aria-hidden="true" />
            )}
            <span className="composer-mention-chip__label">{displayName}</span>
            <button
              type="button"
              className="composer-mention-chip__remove"
              aria-label={t(isDir ? 'composer.aria.removeFolderMention' : 'composer.aria.removeFileMention')}
              onClick={() => onRemoveWorkspaceMention(item.path, item.kind)}
            >
              <X size={10} aria-hidden="true" />
            </button>
          </span>
        );
      })}

      {citations.map((entry) => {
        const view =
          aggregateCitationChipView(entry.citation, entry.hostName, t) ??
          mentionChipView(entry.citation, entry.hostName, t);
        const providerLabel = entry.citation.source.nativeId.startsWith('aggregate:host:')
          ? t('composer.agentMessage.readOnlyContext')
          : mentionProviderLabel(entry.citation.source.providerId, t);
        const shortTitle = truncateChipTitle(view.title, 19);
        const tooltip = [view.title, view.source, view.snapshot, view.preview]
          .filter(Boolean)
          .join(' · ');
        return (
          <span
            key={entry.identityKey}
            className="composer-mention-chip"
            data-mention-chip-kind="session"
            data-mention-identity={entry.identityKey}
            title={tooltip}
            role="listitem"
          >
            <MessageSquare size={11} className="composer-mention-chip__icon" aria-hidden="true" />
            <span className="composer-mention-chip__label">{shortTitle}</span>
            <span className="composer-mention-chip__meta">· {providerLabel}</span>
            <button
              type="button"
              className="composer-mention-chip__remove"
              aria-label={t('composer.aria.removeCitation')}
              onClick={() => onRemoveCitation(entry.identityKey)}
            >
              <X size={10} aria-hidden="true" />
            </button>
          </span>
        );
      })}

      {automationChips.length > 0 ? (
        <AutomationMentionChips
          chips={[...automationChips]}
          onRemove={onRemoveAutomationChip}
        />
      ) : null}
    </div>
  );
}
