import * as React from 'react';
import { AtSign, FileCode2, Folder, Link2, Search, Server, Sparkles, X } from 'lucide-react';
import type {
  DiscoveredMcpEntry,
  DiscoveredSkillEntry,
  FileHit,
  MentionHit,
} from '../../lib/api';
import { mentionProviderLabel } from '../../lib/mentions';
import { useT, type Translator } from '../../i18n/store';
import '../../i18n/automationBridgeCatalogs';
import '../../i18n/aggregateMentionCatalogs';
import type { MessageKey } from '../../i18n/types';
import { IconButton, Spinner } from '../ui';
import {
  aggregateKindLabel,
  isAggregateMentionToken,
  type AggregateMentionCandidate,
} from './AggregateMentionHelpers';
import { AggregateKindIcon } from './useAggregateMentions';
import {
  AutomationKindIcon,
  isAutomationMentionToken,
  type AutomationPaletteCandidate,
} from './AutomationMentionChips';

export type UnifiedMentionTab = 'all' | 'files' | 'folders' | 'skills' | 'mcp' | 'sessions' | 'automation' | 'aggregate';

export interface MentionTriggerMatch {
  start: number;
  end: number;
  query: string;
}

export type UnifiedMentionEntry =
  | { kind: 'file'; key: string; label: string; detail: string; hit: FileHit }
  | { kind: 'folder'; key: string; label: string; detail: string; hit: FileHit }
  | { kind: 'skill'; key: string; label: string; detail: string; skill: DiscoveredSkillEntry }
  | { kind: 'mcp'; key: string; label: string; detail: string; server: DiscoveredMcpEntry }
  | { kind: 'session'; key: string; label: string; detail: string; hit: MentionHit }
  | { kind: 'automation'; key: string; label: string; detail: string; candidate: AutomationPaletteCandidate }
  | { kind: 'aggregate'; key: string; label: string; detail: string; candidate: AggregateMentionCandidate };

export const MENTION_TABS: ReadonlyArray<{ id: UnifiedMentionTab; labelKey: MessageKey }> = [
  { id: 'all', labelKey: 'composer.mentionPalette.tab.all' },
  { id: 'files', labelKey: 'composer.mentionPalette.tab.files' },
  { id: 'folders', labelKey: 'composer.mentionPalette.tab.folders' },
  { id: 'sessions', labelKey: 'composer.mentionPalette.tab.sessions' },
  { id: 'skills', labelKey: 'composer.mentionPalette.tab.skills' },
  { id: 'mcp', labelKey: 'composer.mentionPalette.tab.mcp' },
  { id: 'automation', labelKey: 'composer.mentionPalette.tab.automation' },
  { id: 'aggregate', labelKey: 'composer.mentionPalette.tab.aggregate' },
];

export function detectMentionTrigger(value: string, caret: number): MentionTriggerMatch | null {
  const clamped = Math.max(0, Math.min(caret, value.length));
  const before = value.slice(0, clamped);
  const match = /(?:^|\s)@([^\s@]*)$/.exec(before);
  if (!match) return null;
  const query = match[1] ?? '';
  const start = clamped - query.length - 1;
  return { start, end: clamped, query };
}

export function extractMentionTokens(draft: string): string[] {
  const tokens: string[] = [];
  const regex = /(?:^|\s)(@[^\s@]+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(draft)) !== null) {
    if (match[1]) tokens.push(match[1]);
  }
  return tokens;
}

export function areMentionsManagedByPalette(
  draft: string,
  insertedTokens: ReadonlySet<string>,
): boolean {
  const tokens = extractMentionTokens(draft);
  if (tokens.length === 0) return false;
  return tokens.every(
    (token) =>
      token.startsWith('@skill:') ||
      token.startsWith('@mcp:') ||
      isAutomationMentionToken(token) ||
      isAggregateMentionToken(token) ||
      insertedTokens.has(token),
  );
}

export function buildUnifiedMentionEntries({
  tab,
  query,
  files,
  skills,
  mcpServers,
  sessions,
  automation = [],
  aggregates = [],
  t,
}: {
  tab: UnifiedMentionTab;
  query: string;
  files: readonly FileHit[];
  skills: readonly DiscoveredSkillEntry[];
  mcpServers: readonly DiscoveredMcpEntry[];
  sessions: readonly MentionHit[];
  automation?: readonly AutomationPaletteCandidate[];
  aggregates?: readonly AggregateMentionCandidate[];
  t?: Translator['t'];
}): UnifiedMentionEntry[] {
  const q = query.trim().toLowerCase();
  const matches = (value: string) => !q || value.toLowerCase().includes(q);
  const items: UnifiedMentionEntry[] = [];

  if (tab === 'all' || tab === 'files') {
    const fileCap = tab === 'all' ? 8 : 20;
    let added = 0;
    for (const hit of files) {
      if (hit.kind === 'dir') continue;
      items.push({
        kind: 'file',
        key: `file:${hit.root}:${hit.path}`,
        label: hit.name,
        detail: hit.path,
        hit,
      });
      added += 1;
      if (added >= fileCap) break;
    }
  }

  if (tab === 'all' || tab === 'folders') {
    const folderCap = tab === 'all' ? 6 : 20;
    let added = 0;
    for (const hit of files) {
      if (hit.kind !== 'dir') continue;
      const cleanName = hit.name.replace(/\/+$/, '');
      const cleanPath = hit.path.replace(/\/+$/, '');
      items.push({
        kind: 'folder',
        key: `folder:${hit.root}:${cleanPath}`,
        label: `${cleanName}/`,
        detail: `${cleanPath}/`,
        hit: { ...hit, path: cleanPath, name: cleanName, kind: 'dir' },
      });
      added += 1;
      if (added >= folderCap) break;
    }
  }

  if (tab === 'all' || tab === 'skills') {
    const skillCap = tab === 'all' ? 6 : 20;
    for (const skill of skills) {
      if (!matches(`${skill.id} ${skill.name} ${skill.description}`)) continue;
      items.push({
        kind: 'skill',
        key: `skill:${skill.scope}:${skill.id}`,
        label: `@skill:${skill.id}`,
        detail: skill.description || skill.name,
        skill,
      });
      if (items.filter((i) => i.kind === 'skill').length >= skillCap) break;
    }
  }

  if (tab === 'all' || tab === 'mcp') {
    const mcpCap = tab === 'all' ? 6 : 20;
    for (const server of mcpServers) {
      if (!server.enabled) continue;
      if (!matches(`${server.name} ${server.source} ${server.transport}`)) continue;
      items.push({
        kind: 'mcp',
        key: `mcp:${server.source}:${server.name}`,
        label: `@mcp:${server.name}`,
        detail: `${server.transport} · ${server.source}`,
        server,
      });
      if (items.filter((i) => i.kind === 'mcp').length >= mcpCap) break;
    }
  }

  if (tab === 'all' || tab === 'sessions') {
    const sessCap = tab === 'all' ? 5 : 20;
    for (const hit of sessions) {
      const title = hit.title || hit.nativeId;
      const providerLabel = mentionProviderLabel(hit.provider, t);
      const hostLabel = hit.hostName ?? hit.hostId;
      if (!matches(`${title} ${hit.nativeId} ${hit.provider} ${providerLabel} ${hostLabel} ${hit.hostId}`)) continue;
      items.push({
        kind: 'session',
        key: `session:${hit.identityKey}`,
        label: title,
        detail: `${providerLabel} · ${hostLabel}`,
        hit,
      });
      if (items.filter((i) => i.kind === 'session').length >= sessCap) break;
    }
  }

  if (tab === 'all' || tab === 'automation') {
    const autoCap = tab === 'all' ? 6 : 20;
    for (const candidate of automation) {
      if (!matches(`${candidate.label} ${candidate.detail} ${candidate.automationKind}`)) continue;
      items.push({
        kind: 'automation',
        key: candidate.key,
        label: candidate.label,
        detail: candidate.detail,
        candidate,
      });
      if (items.filter((i) => i.kind === 'automation').length >= autoCap) break;
    }
  }

  if (tab === 'all' || tab === 'aggregate') {
    const aggCap = tab === 'all' ? 6 : 20;
    const aggPrefix = /^@?(host|date|recap|today):?(.*)$/i.exec(q);
    const aggSub = aggPrefix ? (aggPrefix[2] ?? '').trim() : q;
    for (const candidate of aggregates) {
      const hay = `${candidate.label} ${candidate.token} ${candidate.ref} ${candidate.detail} ${candidate.kind} ${candidate.hostName ?? ''} ${candidate.periodKey ?? ''}`.toLowerCase();
      const matched =
        !q ||
        hay.includes(q) ||
        Boolean(
          aggPrefix &&
            ((aggPrefix[1]!.toLowerCase() === 'today' && candidate.kind === 'date' && hay.includes('today')) ||
              (aggPrefix[1]!.toLowerCase() === candidate.kind && (!aggSub || hay.includes(aggSub)))),
        );
      if (!matched) continue;
      items.push({
        kind: 'aggregate',
        key: candidate.key,
        label: candidate.label,
        detail: candidate.detail,
        candidate,
      });
      if (items.filter((i) => i.kind === 'aggregate').length >= aggCap) break;
    }
  }

  return items;
}

export interface ComposerUnifiedMentionPaletteProps {
  id?: string;
  tab: UnifiedMentionTab;
  items: readonly UnifiedMentionEntry[];
  activeIndex: number;
  loading?: boolean;
  showSearch?: boolean;
  searchQuery?: string;
  searchInputRef?: React.RefObject<HTMLInputElement | null>;
  error?: string;
  onSearchChange?: (query: string) => void;
  onSearchKeyDown?: (event: React.KeyboardEvent<HTMLInputElement>) => void;
  onClose?: () => void;
  onSelectTab: (tab: UnifiedMentionTab) => void;
  onChoose: (entry: UnifiedMentionEntry) => void;
}

export function ComposerUnifiedMentionPalette({
  id = 'composer-unified-mention-palette',
  tab = 'all',
  items = [],
  activeIndex = 0,
  loading = false,
  showSearch = false,
  searchQuery = '',
  searchInputRef,
  error = '',
  onSearchChange,
  onSearchKeyDown,
  onClose,
  onSelectTab = () => {},
  onChoose = () => {},
}: Partial<ComposerUnifiedMentionPaletteProps>) {
  const { t } = useT();
  const active = React.useRef<HTMLButtonElement>(null);
  React.useLayoutEffect(() => {
    active.current?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, items.length, tab]);

  return (
    <div
      className="composer-picker"
      id={id}
      role="listbox"
      aria-label={t('composer.mentionPalette.title')}
    >
      <div className="composer-picker-head">
        <AtSign size={12} aria-hidden="true" />
        <span>{t('composer.mentionPalette.title')}</span>
        {loading ? <Spinner size={10} /> : null}
        {onClose ? (
          <span className="composer-picker-head-actions">
            <IconButton
              icon={X}
              label={t('composer.aria.closePicker')}
              onClick={onClose}
            />
          </span>
        ) : null}
      </div>
      {showSearch ? (
        <div className="composer-picker-search">
          <Search size={12} aria-hidden="true" />
          <input
            ref={searchInputRef}
            value={searchQuery}
            placeholder={t('composer.mentionPalette.searchPlaceholder')}
            aria-label={t('composer.mentionPalette.searchAria')}
            onChange={(event) => onSearchChange?.(event.target.value)}
            onKeyDown={onSearchKeyDown}
          />
        </div>
      ) : null}
      <div className="composer-mention-tabs" role="tablist">
        {MENTION_TABS.map((entry) => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            aria-selected={tab === entry.id}
            className={`composer-mention-tab${tab === entry.id ? ' is-active' : ''}`}
            onClick={() => onSelectTab(entry.id)}
          >
            {t(entry.labelKey)}
          </button>
        ))}
      </div>
      {error ? (
        <div className="composer-picker-empty composer-picker-error">{error}</div>
      ) : null}
      {items.length === 0 ? (
        <div className="composer-picker-empty">
          {loading ? t('composer.picker.searchingWorkspace') : t('composer.mentionPalette.empty')}
        </div>
      ) : (
        items.map((entry, index) => (
          <button
            type="button"
            key={entry.key}
            ref={index === activeIndex ? active : null}
            title={entry.detail || entry.label}
            role="option"
            aria-selected={index === activeIndex}
            className={`composer-picker-item${index === activeIndex ? ' is-active' : ''}`}
            data-mention-kind={entry.kind}
            onClick={() => onChoose(entry)}
          >
            {entry.kind === 'file' ? (
              <FileCode2 size={12} aria-hidden="true" />
            ) : entry.kind === 'folder' ? (
              <Folder size={12} aria-hidden="true" />
            ) : entry.kind === 'skill' ? (
              <Sparkles size={12} aria-hidden="true" />
            ) : entry.kind === 'mcp' ? (
              <Server size={12} aria-hidden="true" />
            ) : entry.kind === 'automation' ? (
              <AutomationKindIcon kind={entry.candidate.automationKind} />
            ) : entry.kind === 'aggregate' ? (
              <AggregateKindIcon kind={entry.candidate.kind} />
            ) : (
              <Link2 size={12} aria-hidden="true" />
            )}
            <span className="composer-picker-label">{entry.label}</span>
            {entry.kind === 'session' ? (
              <>
                <span className="composer-palette-badge" data-provider={entry.hit.provider}>
                  {mentionProviderLabel(entry.hit.provider, t)}
                </span>
                <span className="composer-picker-path">
                  {entry.hit.hostName ?? entry.hit.hostId}
                </span>
              </>
            ) : entry.kind === 'aggregate' ? (
              <>
                <span className="composer-palette-badge" data-aggregate-kind={entry.candidate.kind}>
                  {aggregateKindLabel(entry.candidate.kind, t)}
                </span>
                <span className="composer-picker-path">{entry.detail}</span>
              </>
            ) : (
              <span className="composer-picker-path">{entry.detail}</span>
            )}
          </button>
        ))
      )}
    </div>
  );
}
