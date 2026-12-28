import * as React from 'react';
import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { Link2, Trash2, X, ImagePlus } from 'lucide-react';
import {
  api,
  ApiError,
  type AutomationBrowserTab,
  type AutomationDesktopScreen,
  type AutomationDesktopWindow,
  type FileHit,
  type HostProviderCapability,
  type HostSlashCommandsResponse,
  type MediaRef,
  type MentionCitation,
  type MentionHit,
  type ProviderId,
  type SlashCommandItem,
} from '../../lib/api';
import { aggregateCitationChipView } from './AggregateMentionHelpers';
import { useAggregateMentions } from './useAggregateMentions';
import {
  buildAutomationMentionCandidates,
  chipFromResolvedItem,
  type AutomationContextChip,
  type AutomationPaletteCandidate,
} from './AutomationMentionChips';
import {
  stripMentionTokenFromText,
  type WorkspaceMentionDraft,
} from './ComposerMentionChipBar';
import { basename, formatBytes } from '../../lib/format';
import { parseBtwSlashCommand } from '../../lib/inputSemantics';
import { mentionChipView } from '../../lib/mentions';
import { tNow, useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';
import { IconButton } from '../ui';
import {
  ComposerSlashPalette,
  detectSlashTrigger,
  filterSlashCommands,
  isKnownSlashDraft,
} from './ComposerSlashPalette';
import {
  areMentionsManagedByPalette,
  buildUnifiedMentionEntries,
  ComposerUnifiedMentionPalette,
  detectMentionTrigger,
  type UnifiedMentionEntry,
  type UnifiedMentionTab,
} from './ComposerUnifiedMentionPalette';

export type { WorkspaceMentionDraft } from './ComposerMentionChipBar';

export interface CitationDraft {
  identityKey: string;
  hostName: string | null;
  citation: MentionCitation;
}

export type FilePickerState =
  | { kind: 'slash'; start: number; end: number; query: string }
  | { kind: 'files'; start: number; end: number; query: string };

export interface UseComposerPickersOptions {
  hostId: string | null;
  sessionId: string | null;
  isAgy: boolean;
  provider?: ProviderId;
  cwd?: string | null;
  workspaceId?: string | null;
  disableSlash?: boolean;
  capability: HostProviderCapability | null;
  text: string;
  persistText: (next: string) => void;
  onCloseMenus: () => void;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
}

export interface ComposerPickersState {
  picker: FilePickerState | null;
  pickerIndex: number;
  slashItems?: SlashCommandItem[];
  slashLoading?: boolean;
  mentionTab?: UnifiedMentionTab;
  unifiedMentionItems?: UnifiedMentionEntry[];
  fileHits: FileHit[];
  filesLoading: boolean;
  citations: CitationDraft[];
  workspaceMentions?: WorkspaceMentionDraft[];
  automationChips?: AutomationContextChip[];
  mentionOpen: boolean;
  mentionQuery: string;
  mentionHits: MentionHit[];
  mentionLoading: boolean;
  mentionError: string;
  mentionBusyKey: string;
  mentionInputRef: RefObject<HTMLInputElement | null>;
  hasOpenPicker: boolean;
  setMentionTab?: (tab: UnifiedMentionTab) => void;
  setMentionQuery: (query: string) => void;
  syncPicker: (value: string, caret: number) => void;
  chooseFile: (hit: FileHit) => void;
  chooseSlashCommand?: (item: SlashCommandItem) => void;
  chooseUnifiedMention?: (entry: UnifiedMentionEntry) => void;
  toggleMentionPicker: () => void;
  addCitation: (hit: MentionHit) => Promise<void>;
  removeCitation: (identityKey: string) => void;
  removeWorkspaceMention?: (path: string, kind: 'file' | 'dir') => void;
  removeAutomationChip?: (token: string) => void;
  handleTextareaKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  suppressSlashBlock?: (draft: string) => boolean;
  suppressNativeHandoff?: (draft: string) => boolean;
  closePickers: () => void;
  resetPickers: () => void;
  restoreCitations: (entries: CitationDraft[]) => void;
  restoreWorkspaceMentions?: (entries: WorkspaceMentionDraft[]) => void;
  restoreAutomationChips?: (entries: AutomationContextChip[]) => void;
  clearFilePicker: () => void;
}

function pickerMessageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function useComposerPickers({
  hostId,
  sessionId,
  isAgy,
  provider,
  cwd,
  workspaceId,
  disableSlash = false,
  capability: _capability,
  text,
  persistText,
  onCloseMenus,
  t,
}: UseComposerPickersOptions): ComposerPickersState {
  const activeProvider: ProviderId = provider ?? (isAgy ? 'agy' : 'codex');
  const [picker, setPicker] = useState<FilePickerState | null>(null);
  const [pickerIndex, setPickerIndex] = useState(0);
  const [slashCatalog, setSlashCatalog] = useState<HostSlashCommandsResponse | null>(null);
  const [slashLoading, setSlashLoading] = useState(false);
  const [mentionTab, setMentionTab] = useState<UnifiedMentionTab>('all');
  const [inlineSessions, setInlineSessions] = useState<MentionHit[]>([]);
  const [fileHits, setFileHits] = useState<FileHit[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [citations, setCitations] = useState<CitationDraft[]>([]);
  const [workspaceMentions, setWorkspaceMentions] = useState<WorkspaceMentionDraft[]>([]);
  const [automationChips, setAutomationChips] = useState<AutomationContextChip[]>([]);
  const [automationTabs, setAutomationTabs] = useState<AutomationBrowserTab[]>([]);
  const [automationWindows, setAutomationWindows] = useState<AutomationDesktopWindow[]>([]);
  const [automationScreens, setAutomationScreens] = useState<AutomationDesktopScreen[]>([]);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState('');
  const [mentionHits, setMentionHits] = useState<MentionHit[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [mentionError, setMentionError] = useState('');
  const [mentionBusyKey, setMentionBusyKey] = useState('');
  const mentionInputRef = useRef<HTMLInputElement>(null);
  const insertedMentionsRef = useRef<Set<string>>(new Set());

  const paletteActive = picker?.kind === 'files' || mentionOpen;
  const activeQuery = mentionOpen ? mentionQuery : picker?.kind === 'files' ? picker.query : '';

  useEffect(() => {
    insertedMentionsRef.current.clear();
  }, [hostId, sessionId]);

  useEffect(() => {
    if (!hostId || disableSlash) {
      setSlashCatalog(null);
      return;
    }
    let active = true;
    setSlashLoading(true);
    void api
      .slashCommands(hostId, { provider: activeProvider, sessionId, cwd })
      .then((res) => { if (active) setSlashCatalog(res); })
      .catch(() => { if (active) setSlashCatalog(null); })
      .finally(() => { if (active) setSlashLoading(false); });
    return () => { active = false; };
  }, [hostId, activeProvider, sessionId, cwd, disableSlash]);

  const slashItems =
    picker?.kind === 'slash'
      ? filterSlashCommands(slashCatalog?.commands ?? [], picker.query)
      : [];
  const agg = useAggregateMentions({
    pickerOpen: paletteActive,
    query: activeQuery,
    setCitations,
    setMentionBusyKey,
    setMentionError,
    t,
  });
  const unifiedMentionItems = paletteActive
    ? buildUnifiedMentionEntries({
        tab: mentionTab,
        query: activeQuery,
        files: fileHits,
        skills: slashCatalog?.skills ?? [],
        mcpServers: slashCatalog?.mcpServers ?? [],
        sessions: mentionOpen ? mentionHits : inlineSessions,
        aggregates: agg.candidates,
        automation: buildAutomationMentionCandidates({
          query: activeQuery,
          tabs: automationTabs,
          windows: automationWindows,
          screens: automationScreens,
          t,
        }),
        t,
      })
    : [];

  useEffect(() => {
    if (!paletteActive) return;
    let active = true;
    void Promise.all([
      api.listAutomationTabs().catch(() => ({ tabs: [] as AutomationBrowserTab[] })),
      api.listAutomationWindows().catch(() => ({ windows: [] as AutomationDesktopWindow[] })),
      api.listAutomationScreens().catch(() => ({ screens: [] as AutomationDesktopScreen[] })),
    ]).then(([tabRes, winRes, screenRes]) => {
      if (!active) return;
      setAutomationTabs(tabRes.tabs);
      setAutomationWindows(winRes.windows);
      setAutomationScreens(screenRes.screens);
    });
    return () => { active = false; };
  }, [paletteActive]);

  useEffect(() => {
    if (!paletteActive) return;
    let active = true;
    setFilesLoading(true);
    setMentionLoading(true);
    setMentionError('');
    const timer = window.setTimeout(() => {
      const fetchEntries = async (): Promise<FileHit[]> => {
        if (!hostId) return [];
        if (sessionId) {
          try {
            const res = await api.files(hostId, sessionId, activeQuery, cwd);
            if (res.files.length > 0 || (!cwd && !workspaceId)) return res.files;
          } catch {
            /* fall through to session-independent search */
          }
        }
        if (cwd || workspaceId) {
          const res = await api
            .searchWorkspaceEntries(hostId, { cwd, workspaceId, q: activeQuery })
            .catch(() => ({ entries: [] as FileHit[] }));
          return res.entries;
        }
        return [];
      };
      void Promise.all([
        fetchEntries().catch(() => [] as FileHit[]),
        api
          .mentionIndex({ search: activeQuery, archived: 'all', limit: mentionOpen ? 40 : 12 })
          .catch((cause) => {
            if (mentionOpen && active) {
              setMentionError(pickerMessageOf(cause, t('composer.error.searchConversations')));
            }
            return { mentions: [] as MentionHit[] };
          }),
      ])
        .then(([entries, sessionRes]) => {
          if (!active) return;
          setFileHits(entries);
          if (mentionOpen) setMentionHits(sessionRes.mentions);
          else setInlineSessions(sessionRes.mentions);
        })
        .finally(() => {
          if (!active) return;
          setFilesLoading(false);
          setMentionLoading(false);
        });
    }, activeQuery.trim() ? 140 : 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [paletteActive, mentionOpen, activeQuery, hostId, sessionId, cwd, workspaceId]);

  useEffect(() => {
    if (mentionOpen) mentionInputRef.current?.focus();
  }, [mentionOpen]);

  const syncPicker = (value: string, caret: number) => {
    if (!disableSlash) {
      const slashMatch = detectSlashTrigger(value, caret);
      if (slashMatch) {
        if (picker?.kind !== 'slash' || picker.query !== slashMatch.query || picker.start !== slashMatch.start) {
          setPickerIndex(0);
        }
        setMentionOpen(false);
        setPicker({ kind: 'slash', ...slashMatch });
        return;
      }
    }
    const mentionMatch = detectMentionTrigger(value, caret);
    if (mentionMatch) {
      if (picker?.kind !== 'files' || picker.query !== mentionMatch.query || picker.start !== mentionMatch.start) {
        setPickerIndex(0);
      }
      setMentionOpen(false);
      setPicker({ kind: 'files', ...mentionMatch });
      return;
    }
    setPicker(null);
  };

  const addWorkspaceMention = (hit: FileHit) => {
    const kind: 'file' | 'dir' = hit.kind === 'dir' ? 'dir' : 'file';
    const cleanPath = kind === 'dir' ? hit.path.replace(/\/+$/, '') : hit.path;
    const cleanName = kind === 'dir' ? hit.name.replace(/\/+$/, '') : hit.name;
    setWorkspaceMentions((current) =>
      current.some((item) => item.kind === kind && item.path === cleanPath)
        ? current
        : [...current, { path: cleanPath, kind, name: cleanName, root: hit.root }],
    );
  };

  const removeWorkspaceMention = (targetPath: string, kind: 'file' | 'dir') => {
    setWorkspaceMentions((current) =>
      current.filter((item) => !(item.path === targetPath && item.kind === kind)),
    );
  };

  const chooseSlashCommand = (item: SlashCommandItem) => {
    if (!picker) return;
    persistText(text.slice(0, picker.start) + item.insertText + text.slice(picker.end));
    setPicker(null);
  };

  const chooseFile = (hit: FileHit) => {
    if (picker?.kind === 'files') {
      persistText(stripMentionTokenFromText(text, picker.start, picker.end));
      setPicker(null);
    } else if (mentionOpen) {
      setMentionOpen(false);
      setMentionQuery('');
    }
    addWorkspaceMention(hit);
  };

  const attachAutomationCandidate = (candidate: AutomationPaletteCandidate) => {
    const loadingChip: AutomationContextChip = {
      token: candidate.token,
      kind: candidate.automationKind,
      targetId: candidate.targetId ?? null,
      label: candidate.token,
      summary: candidate.detail,
      status: 'loading',
      text: '',
      truncated: false,
      errorMessage: null,
    };
    setAutomationChips((cur) => (cur.some((c) => c.token === candidate.token) ? cur : [...cur, loadingChip]));
    void api
      .resolveAutomationContext([{ kind: candidate.automationKind, targetId: candidate.targetId, token: candidate.token }])
      .then((res) => {
        const resolved = res.items[0];
        if (!resolved) return;
        const nextChip = chipFromResolvedItem(resolved);
        setAutomationChips((cur) => cur.map((c) => (c.token === candidate.token ? nextChip : c)));
      })
      .catch((cause) => {
        const msg = pickerMessageOf(cause, t('composer.automation.status.error'));
        setAutomationChips((cur) => cur.map((c) => (c.token === candidate.token ? { ...c, status: 'error', errorMessage: msg } : c)));
      });
  };

  const removeAutomationChip = (token: string) => {
    setAutomationChips((current) => current.filter((chip) => chip.token !== token));
  };

  const chooseUnifiedMention = (entry: UnifiedMentionEntry) => {
    if (entry.kind === 'file' || entry.kind === 'folder') {
      chooseFile(entry.kind === 'folder' ? { ...entry.hit, kind: 'dir' } : entry.hit);
      return;
    }
    if (entry.kind === 'skill') {
      const token = `@skill:${entry.skill.id}`;
      insertedMentionsRef.current.add(token);
      if (picker) persistText(text.slice(0, picker.start) + `${token} ` + text.slice(picker.end));
      else persistText(text ? `${text.trimEnd()} ${token} ` : `${token} `);
      setPicker(null);
      setMentionOpen(false);
      return;
    }
    if (entry.kind === 'mcp') {
      const token = `@mcp:${entry.server.name}`;
      insertedMentionsRef.current.add(token);
      if (picker) persistText(text.slice(0, picker.start) + `${token} ` + text.slice(picker.end));
      else persistText(text ? `${text.trimEnd()} ${token} ` : `${token} `);
      setPicker(null);
      setMentionOpen(false);
      return;
    }
    if (entry.kind === 'automation') {
      insertedMentionsRef.current.add(entry.candidate.token);
      if (picker) persistText(text.slice(0, picker.start) + `${entry.candidate.token} ` + text.slice(picker.end));
      else persistText(text ? `${text.trimEnd()} ${entry.candidate.token} ` : `${entry.candidate.token} `);
      setPicker(null);
      setMentionOpen(false);
      attachAutomationCandidate(entry.candidate);
      return;
    }
    if (entry.kind === 'aggregate') {
      if (picker) persistText(stripMentionTokenFromText(text, picker.start, picker.end));
      setPicker(null);
      setMentionOpen(false);
      void agg.resolveCandidate(entry.candidate);
      return;
    }
    if (picker) persistText(stripMentionTokenFromText(text, picker.start, picker.end));
    setPicker(null);
    void addCitation(entry.hit);
  };

  const toggleMentionPicker = () => {
    onCloseMenus();
    setPicker(null);
    setMentionError('');
    if (mentionOpen) {
      setMentionOpen(false);
      return;
    }
    setMentionTab('all');
    setMentionQuery('');
    setPickerIndex(0);
    setMentionOpen(true);
  };

  const addCitation = async (hit: MentionHit) => {
    if (mentionBusyKey) return;
    setMentionBusyKey(hit.identityKey);
    setMentionError('');
    try {
      const result = await api.resolveMention({
        provider: hit.provider,
        hostId: hit.hostId,
        nativeId: hit.nativeId,
        identityKey: hit.identityKey,
        turns: 3,
      });
      setCitations((current) =>
        current.some((entry) => entry.identityKey === result.citation.identityKey)
          ? current
          : [...current, { identityKey: result.citation.identityKey, hostName: hit.hostName, citation: result.citation }],
      );
      setMentionOpen(false);
      setMentionQuery('');
    } catch (cause) {
      setMentionError(pickerMessageOf(cause, t('composer.error.resolveConversation')));
    } finally {
      setMentionBusyKey('');
    }
  };

  const removeCitation = (identityKey: string) => {
    setCitations((current) => current.filter((entry) => entry.identityKey !== identityKey));
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (event.nativeEvent.isComposing) return false;
    if (picker) {
      const count = picker.kind === 'slash' ? slashItems.length : unifiedMentionItems.length;
      if (event.key === 'Escape') { event.preventDefault(); setPicker(null); return true; }
      if (event.key === 'ArrowDown') { event.preventDefault(); setPickerIndex((c) => (count ? (c + 1) % count : 0)); return true; }
      if (event.key === 'ArrowUp') { event.preventDefault(); setPickerIndex((c) => (count ? (c - 1 + count) % count : 0)); return true; }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const clamped = Math.min(pickerIndex, Math.max(0, count - 1));
        if (picker.kind === 'slash') {
          const item = slashItems[clamped];
          if (item) chooseSlashCommand(item);
        } else {
          const entry = unifiedMentionItems[clamped];
          if (entry) chooseUnifiedMention(entry);
        }
        return true;
      }
    }
    if (mentionOpen && event.key === 'Escape') {
      event.preventDefault();
      setMentionOpen(false);
      return true;
    }
    return false;
  };

  const closePickers = () => { setMentionOpen(false); setPicker(null); };
  const resetPickers = () => {
    setPicker(null);
    setCitations([]);
    setWorkspaceMentions([]);
    setAutomationChips([]);
    setMentionOpen(false);
    insertedMentionsRef.current.clear();
  };

  const suppressSlashBlock = (draft: string) =>
    parseBtwSlashCommand(draft) !== null ||
    isKnownSlashDraft(draft, slashCatalog?.commands ?? []);
  const suppressNativeHandoff = (draft: string) => {
    const trimmed = draft.trimStart();
    const hasSlash = trimmed.startsWith('/');
    const hasAt = /(?:^|\s)@[^\s@]+/.test(draft);
    if (!hasSlash && !hasAt) return false;
    if (hasSlash && !suppressSlashBlock(draft)) return false;
    if (hasAt && !areMentionsManagedByPalette(draft, insertedMentionsRef.current)) return false;
    return true;
  };

  return {
    picker, pickerIndex, slashItems, slashLoading, mentionTab, unifiedMentionItems,
    fileHits, filesLoading, citations, workspaceMentions, automationChips,
    mentionOpen, mentionQuery, mentionHits, mentionLoading, mentionError, mentionBusyKey,
    mentionInputRef,
    hasOpenPicker: Boolean(picker || mentionOpen),
    setMentionTab: (tab) => { setMentionTab(tab); setPickerIndex(0); },
    setMentionQuery: (q) => { setMentionQuery(q); setPickerIndex(0); },
    syncPicker, chooseFile, chooseSlashCommand, chooseUnifiedMention, toggleMentionPicker,
    addCitation, removeCitation, removeWorkspaceMention, removeAutomationChip,
    handleTextareaKeyDown, suppressSlashBlock, suppressNativeHandoff,
    closePickers, resetPickers,
    restoreCitations: setCitations,
    restoreWorkspaceMentions: setWorkspaceMentions,
    restoreAutomationChips: setAutomationChips,
    clearFilePicker: () => setPicker(null),
  };
}

export function ComposerCitationsList({
  citations,
  onRemove,
}: {
  citations: CitationDraft[];
  onRemove: (identityKey: string) => void;
}) {
  const { t } = useT();
  if (citations.length === 0) return null;
  return (
    <div className="citation-list">
      {citations.map((entry) => {
        const view = aggregateCitationChipView(entry.citation, entry.hostName, t) ?? mentionChipView(entry.citation, entry.hostName, t);
        return (
          <div className="citation-row" key={entry.identityKey}>
            <Link2 size={13} aria-hidden="true" />
            <div className="citation-main">
              <span className="citation-title" title={entry.citation.summary.title}>{view.title}</span>
              <span className="citation-meta">
                {view.source} · {view.snapshot}
                {view.truncated ? ` · ${t('composer.citation.truncated')}` : ''}
              </span>
              {view.preview ? <span className="citation-preview">{view.preview}</span> : null}
            </div>
            <IconButton icon={X} label={t('composer.aria.removeCitation')} onClick={() => onRemove(entry.identityKey)} />
          </div>
        );
      })}
    </div>
  );
}

export function ComposerAttachmentsList({
  attachments,
  onRemove,
}: {
  attachments: MediaRef[];
  onRemove: (index: number) => void;
}) {
  const { t } = useT();
  if (attachments.length === 0) return null;
  return (
    <div className="attachment-list">
      {attachments.map((attachment, index) => (
        <div className="attachment-row" key={`${attachment.url}-${index}`}>
          <ImagePlus size={12} aria-hidden="true" />
          <span className="attachment-name" title={attachment.name || basename(attachment.path ?? '')}>
            {attachment.name || basename(attachment.path ?? '') || t('composer.attachment.image')}
          </span>
          {attachment.bytes ? <span className="muted">{formatBytes(attachment.bytes)}</span> : null}
          <IconButton icon={Trash2} label={t('composer.aria.removeAttachment')} onClick={() => onRemove(index)} />
        </div>
      ))}
    </div>
  );
}

export async function uploadComposerAttachments(
  hostId: string,
  files: FileList | readonly File[],
  t: (key: MessageKey, vars?: Record<string, string | number>) => string,
): Promise<MediaRef[]> {
  const next: MediaRef[] = [];
  for (const file of Array.from(files)) {
    try {
      const media = await api.uploadMedia(hostId, file);
      next.push(media);
    } catch (cause) {
      if (cause instanceof ApiError && (cause.status === 404 || cause.status === 405)) {
        if (file.size > 5 * 1024 * 1024) throw new Error(t('composer.error.fileTooLarge', { name: file.name }));
        next.push({ kind: 'image', url: await fileToDataUrl(file), name: file.name, bytes: file.size, mime: file.type });
      } else throw cause;
    }
  }
  return next;
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(tNow('composer.error.readFile', { name: file.name })));
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error(tNow('composer.error.readFile', { name: file.name })));
    };
    reader.readAsDataURL(file);
  });
}

export function ComposerPickers({
  pickers,
}: {
  pickers: ComposerPickersState;
  cwd?: string | null;
}) {
  const {
    picker, pickerIndex, slashItems = [], slashLoading = false,
    mentionTab = 'all', unifiedMentionItems, fileHits = [], filesLoading,
    mentionOpen, mentionQuery, mentionHits = [], mentionLoading, mentionError, mentionInputRef,
    setMentionTab, chooseFile, chooseSlashCommand, chooseUnifiedMention,
    setMentionQuery, closePickers,
  } = pickers;
  const resolvedMentionItems =
    unifiedMentionItems ??
    (picker?.kind === 'files' || mentionOpen
      ? buildUnifiedMentionEntries({
          tab: mentionTab,
          query: mentionOpen ? mentionQuery : picker?.query ?? '',
          files: fileHits,
          skills: [],
          mcpServers: [],
          sessions: mentionHits,
        })
      : []);

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const count = resolvedMentionItems.length;
    if (event.key === 'Escape') { event.preventDefault(); closePickers(); return; }
    if (event.key === 'ArrowDown') { event.preventDefault(); return; }
    if (event.key === 'Enter' && count > 0) {
      event.preventDefault();
      const chosen = resolvedMentionItems[Math.min(pickerIndex, count - 1)];
      if (chosen) (chooseUnifiedMention ?? ((e) => { if (e.kind === 'file' || e.kind === 'folder') chooseFile(e.hit); }))(chosen);
    }
  };

  return (
    <>
      {picker?.kind === 'slash' ? (
        <ComposerSlashPalette
          items={slashItems}
          activeIndex={pickerIndex}
          loading={slashLoading}
          onChoose={chooseSlashCommand ?? (() => {})}
        />
      ) : null}

      {picker?.kind === 'files' || mentionOpen ? (
        <ComposerUnifiedMentionPalette
          id={mentionOpen ? 'composer-mention-picker' : 'composer-unified-mention-palette'}
          tab={mentionTab}
          items={resolvedMentionItems}
          activeIndex={pickerIndex}
          loading={filesLoading || mentionLoading}
          showSearch={mentionOpen}
          searchQuery={mentionQuery}
          searchInputRef={mentionInputRef}
          error={mentionError}
          onSearchChange={setMentionQuery}
          onSearchKeyDown={handleSearchKeyDown}
          onClose={mentionOpen ? closePickers : undefined}
          onSelectTab={setMentionTab ?? (() => {})}
          onChoose={
            chooseUnifiedMention ??
            ((entry) => { if (entry.kind === 'file' || entry.kind === 'folder') chooseFile(entry.hit); })
          }
        />
      ) : null}

      {!mentionOpen && mentionError ? (
        <div className="composer-picker-empty composer-picker-error" role="alert">{mentionError}</div>
      ) : null}
    </>
  );
}
