import * as React from 'react';
import { AppWindow, Globe, Layers, Monitor, X } from 'lucide-react';
import type {
  AutomationBrowserTab,
  AutomationDesktopScreen,
  AutomationDesktopWindow,
  AutomationMentionKind,
  AutomationResolvedContextItem,
} from '../../lib/api';
import { useT } from '../../i18n/store';
import '../../i18n/automationBridgeCatalogs';
import type { MessageKey } from '../../i18n/types';
import { IconButton, Spinner } from '../ui';

export const AUTOMATION_MENTION_KINDS: readonly AutomationMentionKind[] = [
  'browser',
  'tab',
  'window',
  'screen',
];

export const MAX_PROMPT_AUTOMATION_CHARS = 12_000;

export interface AutomationPaletteCandidate {
  key: string;
  automationKind: AutomationMentionKind;
  token: string;
  targetId?: string;
  label: string;
  detail: string;
}

export interface AutomationContextChip {
  token: string;
  kind: AutomationMentionKind;
  targetId: string | null;
  label: string;
  summary: string;
  status: 'loading' | 'ready' | 'error';
  text: string;
  truncated: boolean;
  errorMessage: string | null;
}

const AUTOMATION_TOKEN_RE = /^@(browser|tab|window|screen)(?::([^\s@]+))?$/;

export function isAutomationMentionToken(token: string): boolean {
  return AUTOMATION_TOKEN_RE.test(token.trim());
}

export function parseAutomationMentionToken(
  token: string,
): { kind: AutomationMentionKind; targetId?: string; token: string } | null {
  const match = AUTOMATION_TOKEN_RE.exec(token.trim());
  if (!match) return null;
  const kind = match[1] as AutomationMentionKind;
  const targetId = match[2]?.trim() || undefined;
  return { kind, targetId, token: targetId ? `@${kind}:${targetId}` : `@${kind}` };
}

export function buildAutomationMentionCandidates({
  query,
  tabs = [],
  windows = [],
  screens = [],
  t,
}: {
  query: string;
  tabs?: readonly AutomationBrowserTab[];
  windows?: readonly AutomationDesktopWindow[];
  screens?: readonly AutomationDesktopScreen[];
  t: (key: MessageKey) => string;
}): AutomationPaletteCandidate[] {
  const q = query.trim().toLowerCase();
  const matches = (value: string) => !q || value.toLowerCase().includes(q);
  const candidates: AutomationPaletteCandidate[] = [];

  const builtins: AutomationPaletteCandidate[] = [
    {
      key: 'automation:browser',
      automationKind: 'browser',
      token: '@browser',
      label: '@browser',
      detail: t('composer.automation.browserSummary'),
    },
    {
      key: 'automation:tab:active',
      automationKind: 'tab',
      token: '@tab',
      label: '@tab',
      detail: t('composer.automation.activeTabSummary'),
    },
    {
      key: 'automation:window:active',
      automationKind: 'window',
      token: '@window',
      label: '@window',
      detail: t('composer.automation.activeWindowSummary'),
    },
    {
      key: 'automation:screen:default',
      automationKind: 'screen',
      token: '@screen',
      label: '@screen',
      detail: t('composer.automation.primaryScreenSummary'),
    },
  ];

  for (const item of builtins) {
    if (matches(`${item.label} ${item.detail} ${item.automationKind}`)) {
      candidates.push(item);
    }
  }

  for (const tab of tabs.slice(0, 8)) {
    const token = `@tab:${tab.id}`;
    const detail = `${tab.title}${tab.url ? ` · ${tab.url}` : ''}`;
    if (!matches(`${token} ${detail}`)) continue;
    candidates.push({
      key: `automation:tab:${tab.id}`,
      automationKind: 'tab',
      token,
      targetId: tab.id,
      label: token,
      detail,
    });
  }

  for (const win of windows.slice(0, 8)) {
    const token = `@window:${win.id}`;
    const detail = `${win.title}${win.appName ? ` · ${win.appName}` : ''}`;
    if (!matches(`${token} ${detail}`)) continue;
    candidates.push({
      key: `automation:window:${win.id}`,
      automationKind: 'window',
      token,
      targetId: win.id,
      label: token,
      detail,
    });
  }

  for (const screen of screens.slice(0, 4)) {
    if (screen.id === 'primary' && screen.width === 0 && screen.height === 0) continue;
    const token = `@screen:${screen.id}`;
    const dims = screen.width > 0 && screen.height > 0 ? ` (${screen.width}x${screen.height})` : '';
    const detail = `${screen.label}${dims}`;
    if (!matches(`${token} ${detail}`)) continue;
    candidates.push({
      key: `automation:screen:id:${screen.id}`,
      automationKind: 'screen',
      token,
      targetId: screen.id,
      label: token,
      detail,
    });
  }

  return candidates;
}

export function chipFromResolvedItem(item: AutomationResolvedContextItem): AutomationContextChip {
  return {
    token: item.token,
    kind: item.kind,
    targetId: item.targetId,
    label: item.label,
    summary: item.summary,
    status: item.ok ? 'ready' : 'error',
    text: item.text,
    truncated: item.truncated,
    errorMessage: item.errorMessage,
  };
}

/**
 * Serializes resolved @browser/@tab/@window/@screen context chips into a
 * bounded, clearly delimited prompt block usable identically across Codex,
 * AGY, Claude Code, and cross-agent handoffs.
 */
export function serializeAutomationContextForPrompt(
  draftText: string,
  chips: readonly AutomationContextChip[] | undefined,
): string {
  if (!chips || chips.length === 0) return draftText;
  const ready = chips.filter((chip) => chip.status === 'ready' && chip.text.trim().length > 0);
  if (ready.length === 0) return draftText;

  const blocks: string[] = [];
  let remaining = MAX_PROMPT_AUTOMATION_CHARS;
  for (const chip of ready) {
    if (remaining <= 0) break;
    const raw = chip.text.trim();
    const body = raw.length > remaining ? `${raw.slice(0, Math.max(0, remaining - 1)).trimEnd()}…` : raw;
    remaining = Math.max(0, remaining - body.length);
    const note = chip.truncated || body.length < raw.length ? ' truncated="true"' : '';
    const safeToken = chip.token.replace(/["<>]/g, '');
    blocks.push(`<context kind="${chip.kind}" ref="${safeToken}"${note}>\n${body}\n</context>`);
  }
  if (blocks.length === 0) return draftText;
  return `${draftText}\n\n<automation-context>\n${blocks.join('\n')}\n</automation-context>`;
}

export function AutomationKindIcon({ kind }: { kind: AutomationMentionKind }) {
  if (kind === 'browser') return <Globe size={12} aria-hidden="true" />;
  if (kind === 'tab') return <Layers size={12} aria-hidden="true" />;
  if (kind === 'window') return <AppWindow size={12} aria-hidden="true" />;
  return <Monitor size={12} aria-hidden="true" />;
}

export function AutomationMentionChips({
  chips,
  onRemove,
}: {
  chips: readonly AutomationContextChip[];
  onRemove: (token: string) => void;
}) {
  const { t } = useT();
  if (chips.length === 0) return null;

  return (
    <div className="automation-chips-list" role="list">
      {chips.map((chip) => {
        const statusLabel =
          chip.status === 'loading'
            ? t('composer.automation.status.loading')
            : chip.status === 'error'
              ? t('composer.automation.status.error')
              : chip.truncated
                ? t('composer.automation.status.truncated')
                : t('composer.automation.status.ready');
        return (
          <div
            key={chip.token}
            role="listitem"
            className={`automation-chip automation-chip--${chip.status}`}
            data-automation-kind={chip.kind}
            title={chip.errorMessage || chip.summary || chip.label}
          >
            {chip.status === 'loading' ? <Spinner size={11} /> : <AutomationKindIcon kind={chip.kind} />}
            <span className="automation-chip-token">{chip.token}</span>
            <span className="automation-chip-meta">{statusLabel}</span>
            <IconButton
              icon={X}
              label={t('composer.automation.removeChip', { label: chip.token })}
              onClick={() => onRemove(chip.token)}
            />
          </div>
        );
      })}
    </div>
  );
}
