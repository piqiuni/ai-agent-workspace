import * as React from 'react';
import { Terminal } from 'lucide-react';
import type { SlashCommandItem, SlashCommandSource } from '../../lib/api';
import { useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';
import { Spinner } from '../ui';

export interface SlashTriggerMatch {
  start: number;
  end: number;
  query: string;
}

export function detectSlashTrigger(value: string, caret: number): SlashTriggerMatch | null {
  const clamped = Math.max(0, Math.min(caret, value.length));
  const before = value.slice(0, clamped);
  const match = /(?:^|\n)[ \t]*\/([^\s/]*)$/.exec(before);
  if (!match) return null;
  const query = match[1] ?? '';
  const start = clamped - query.length - 1;
  return { start, end: clamped, query };
}

export function filterSlashCommands(
  commands: readonly SlashCommandItem[],
  query: string,
  limit = 24,
): SlashCommandItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return commands.slice(0, limit);
  const prefixMatches: SlashCommandItem[] = [];
  const substringMatches: SlashCommandItem[] = [];
  for (const item of commands) {
    const nameLower = item.name.toLowerCase();
    const descLower = item.description.toLowerCase();
    if (nameLower.startsWith(q)) {
      prefixMatches.push(item);
    } else if (nameLower.includes(q) || descLower.includes(q)) {
      substringMatches.push(item);
    }
  }
  return [...prefixMatches, ...substringMatches].slice(0, limit);
}

export function isKnownSlashDraft(
  draft: string,
  commands: readonly SlashCommandItem[],
): boolean {
  const trimmed = draft.trimStart();
  const match = /^\/([^\s/]+)(?:\s|$)/.exec(trimmed);
  if (!match) return false;
  const token = match[1]?.toLowerCase() ?? '';
  if (!token) return false;
  return commands.some((cmd) => cmd.name.toLowerCase() === token);
}

const SOURCE_LABEL_KEY: Record<SlashCommandSource, MessageKey> = {
  builtin: 'composer.slashPalette.source.builtin',
  acp: 'composer.slashPalette.source.acp',
  skill: 'composer.slashPalette.source.skill',
  mcp: 'composer.slashPalette.source.mcp',
};

export interface ComposerSlashPaletteProps {
  items: readonly SlashCommandItem[];
  activeIndex: number;
  loading?: boolean;
  onChoose: (item: SlashCommandItem) => void;
}

export function ComposerSlashPalette({
  items,
  activeIndex,
  loading = false,
  onChoose,
}: ComposerSlashPaletteProps) {
  const { t } = useT();
  const active = React.useRef<HTMLButtonElement>(null);
  React.useLayoutEffect(() => {
    active.current?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, items.length]);

  return (
    <div
      className="composer-picker composer-palette composer-palette--slash"
      id="composer-slash-palette"
      role="listbox"
      aria-label={t('composer.slashPalette.title')}
    >
      <div className="composer-picker-head">
        <Terminal size={12} aria-hidden="true" />
        <span>{t('composer.slashPalette.title')}</span>
        {loading ? <Spinner size={10} /> : null}
      </div>
      {items.length === 0 ? (
        <div className="composer-picker-empty">{t('composer.slashPalette.empty')}</div>
      ) : (
        items.map((item, index) => (
          <button
            type="button"
            key={item.id}
            ref={index === activeIndex ? active : null}
            title={[item.label, item.argumentHint, item.description].filter(Boolean).join(' ')}
            role="option"
            aria-selected={index === activeIndex}
            className={`composer-picker-item${index === activeIndex ? ' is-active' : ''}`}
            data-slash-name={item.name}
            data-slash-source={item.source}
            onClick={() => onChoose(item)}
          >
            <span className="composer-picker-label">{item.label}</span>
            {item.argumentHint ? (
              <span className="composer-palette-hint">{item.argumentHint}</span>
            ) : null}
            <span className={`composer-palette-badge composer-palette-badge--${item.source}`}>
              {t(SOURCE_LABEL_KEY[item.source])}
            </span>
            <span className="composer-palette-desc" title={item.description}>
              {item.description}
            </span>
          </button>
        ))
      )}
    </div>
  );
}
