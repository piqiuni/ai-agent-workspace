import { formatRelative } from './format';

const INTERNAL_WRAPPER_TAG_NAMES =
  'chat-history-summary|chat_history_summary|CONTEXT_SUMMARY|SYSTEM_MESSAGE|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|EPHEMERAL_MESSAGE|environment_context|user_instructions|instructions|permissions\\s+instructions|collaboration_mode|system_instruction|AGENTS_MD|turn_aborted|skill|attached_files|image|system-reminder|local-command-caveat|local-command-stdout|local-command-stderr|command-name|command-message|command-args';

const USER_REQUEST_BLOCK_RE = /<USER_REQUEST\b[^>]*>([\s\S]*?)<\/USER_REQUEST\s*>/i;
const USER_REQUEST_TAG_RE = /<\/?USER_REQUEST\b[^>]*>/gi;
const PAIRED_WRAPPER_RE = new RegExp(
  `<(${INTERNAL_WRAPPER_TAG_NAMES})\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>`,
  'gi',
);
const LEADING_UNCLOSED_WRAPPER_RE = new RegExp(
  `^\\s*<(?:${INTERNAL_WRAPPER_TAG_NAMES})\\b[^>]*>[\\s\\S]*$`,
  'i',
);
const LEADING_CLOSING_WRAPPER_RE = new RegExp(
  `^\\s*<\\/(?:${INTERNAL_WRAPPER_TAG_NAMES})\\s*>`,
  'i',
);
const LINE_UNCLOSED_WRAPPER_RE = new RegExp(
  `^<(?:${INTERNAL_WRAPPER_TAG_NAMES})\\b[^>]*>`,
  'i',
);
const STRAY_CLOSING_WRAPPER_RE = new RegExp(
  `<\\/(?:${INTERNAL_WRAPPER_TAG_NAMES})\\s*>`,
  'gi',
);
const HANDOFF_HEADER_PREFIX = '[Cross-Agent Handoff Context]';
const NEXT_TURN_MARKER_RE = /^###\s+Next Turn Instruction\s*$/im;

function stripHandoffEnvelope(raw: string): string {
  let text = raw;
  for (let i = 0; i < 4; i += 1) {
    const trimmed = text.trimStart();
    if (!trimmed.startsWith(HANDOFF_HEADER_PREFIX)) break;
    const match = NEXT_TURN_MARKER_RE.exec(trimmed);
    if (!match) return '';
    text = trimmed.slice(match.index + match[0].length).replace(/^\r?\n/, '').trim();
  }
  return text;
}

function stripPairedWrapperBlocks(input: string): string {
  let current = input;
  for (let i = 0; i < 4; i += 1) {
    const next = current.replace(PAIRED_WRAPPER_RE, ' ');
    if (next === current) break;
    current = next;
  }
  return current;
}

function workspaceBasename(cwd: string | null | undefined): string {
  if (typeof cwd !== 'string') return '';
  const trimmed = cwd.trim();
  if (!trimmed) return '';
  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized || /^[A-Za-z]:$/.test(normalized)) return '';
  const parts = normalized.split('/').filter(Boolean);
  const last = parts.at(-1) ?? '';
  if (!last || last === '.' || last === '..' || /^[A-Za-z]:$/.test(last)) return '';
  return last;
}

/**
 * Strips internal XML/compaction wrapper tags (paired and unclosed leading tags)
 * while unwrapping `<USER_REQUEST>` to preserve real user prompt text.
 */
export function stripInternalSessionXml(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || !raw) return '';
  let text = stripHandoffEnvelope(raw);
  text = stripPairedWrapperBlocks(text);
  const userRequestMatch = text.match(USER_REQUEST_BLOCK_RE);
  if (userRequestMatch?.[1] !== undefined) {
    text = stripPairedWrapperBlocks(userRequestMatch[1]);
  }
  text = text
    .replace(USER_REQUEST_TAG_RE, ' ')
    .replace(STRAY_CLOSING_WRAPPER_RE, ' ');
  while (LEADING_CLOSING_WRAPPER_RE.test(text)) {
    text = text.replace(LEADING_CLOSING_WRAPPER_RE, '');
  }
  text = text.replace(LEADING_UNCLOSED_WRAPPER_RE, '').trim();
  if (!text) return '';
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 0 && !LINE_UNCLOSED_WRAPPER_RE.test(line));
  return lines.join(' ').replace(/\s+/g, ' ').trim();
}

export interface SanitizeSessionTitleOptions {
  /** Secondary text candidate (e.g. session preview) used if the title is empty after stripping. */
  fallbackText?: string | null;
  /** Explicit workspace display name used for empty-title fallback. */
  workspaceName?: string | null;
  /** Session cwd used to infer workspace basename when workspaceName is omitted. */
  cwd?: string | null;
  /** Preformatted relative timestamp for empty-title fallback. */
  relativeTime?: string | null;
  /** Raw updatedAt timestamp formatted via formatRelative when relativeTime is omitted. */
  updatedAt?: number | null;
  /** Localized fallback label when neither user text nor workspace name exists. */
  untitledLabel?: string;
}

/**
 * Produces a safe, display-ready session title free of internal XML wrappers.
 * Falls back to sanitized secondary text, then `<workspaceName> · <relativeTime>`,
 * then `workspaceName`, then `untitledLabel`.
 */
export function sanitizeSessionDisplayTitle(
  rawTitle: string | null | undefined,
  options: SanitizeSessionTitleOptions = {},
): string {
  const cleanedTitle = stripInternalSessionXml(rawTitle);
  if (cleanedTitle) return cleanedTitle;

  const cleanedFallback = stripInternalSessionXml(options.fallbackText);
  if (cleanedFallback) return cleanedFallback;

  const workspace =
    options.workspaceName?.trim() || workspaceBasename(options.cwd);
  const relative =
    options.relativeTime?.trim() ||
    (options.updatedAt ? formatRelative(options.updatedAt) : '');

  if (workspace && relative) return `${workspace} · ${relative}`;
  if (workspace) return workspace;
  return options.untitledLabel?.trim() || 'Untitled session';
}
