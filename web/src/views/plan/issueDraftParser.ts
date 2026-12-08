import type { DodItem, WorkItemPriority, WorkItemType } from '../../lib/api';

export interface ParsedIssueDraft {
  title: string;
  type?: WorkItemType;
  phase?: string | null;
  priority?: WorkItemPriority;
  ownerFiles: string[];
  dependsOn: string[];
  dod: DodItem[];
  body: string;
}

export interface DeliveryReceiptDraft {
  status: 'done' | 'review' | 'blocked';
  checks: string[];
  summary: string;
  branch?: string;
  files?: string[];
}

const VALID_TYPES = new Set<WorkItemType>(['epic', 'feature', 'bug', 'chore', 'doc']);
const VALID_PRIORITIES = new Set<WorkItemPriority>(['p0', 'p1', 'p2', 'p3']);
const VALID_RECEIPT_STATUS = new Set<DeliveryReceiptDraft['status']>(['done', 'review', 'blocked']);

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseInlineOrCsv(raw: string): string[] {
  const cleaned = raw.trim();
  if (!cleaned) return [];
  const inner =
    cleaned.startsWith('[') && cleaned.endsWith(']') ? cleaned.slice(1, -1) : cleaned;
  return inner
    .split(',')
    .map((entry) => stripQuotes(entry))
    .filter(Boolean);
}

function parseYamlHeader(lines: readonly string[]): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  let currentListKey: string | null = null;

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    if (!line.trim() || line.trim().startsWith('#')) {
      continue;
    }
    const listMatch = /^\s*-\s+(.+)$/.exec(line);
    if (listMatch?.[1] && currentListKey) {
      const existing = out[currentListKey];
      const list = Array.isArray(existing) ? existing : [];
      list.push(stripQuotes(listMatch[1]));
      out[currentListKey] = list;
      continue;
    }
    currentListKey = null;
    const kvMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kvMatch?.[1]) continue;
    const key = kvMatch[1].trim();
    const rest = (kvMatch[2] ?? '').trim();
    if (!rest) {
      out[key] = [];
      currentListKey = key;
    } else if (rest.startsWith('[') && rest.endsWith(']')) {
      out[key] = parseInlineOrCsv(rest);
    } else {
      out[key] = stripQuotes(rest);
    }
  }
  return out;
}

function extractChecklistFromMarkdown(markdown: string): DodItem[] {
  const items: DodItem[] = [];
  for (const rawLine of markdown.split(/\r?\n/)) {
    const match = /^\s*-\s+\[([ xX])\]\s+(.+)$/.exec(rawLine);
    if (match?.[1] && match[2]) {
      const text = match[2].trim();
      if (text) items.push({ text, checked: match[1].toLowerCase() === 'x' });
    }
  }
  return items;
}

function toStringList(value: string | string[] | undefined): string[] {
  if (!value) return [];
  if (Array.isArray(value)) return value.map((item) => item.trim()).filter(Boolean);
  return parseInlineOrCsv(value);
}

function parseIssueDraftBlockBody(rawContent: string): ParsedIssueDraft | null {
  const normalized = rawContent.replace(/\r\n/g, '\n').trim();
  if (!normalized) return null;

  const lines = normalized.split('\n');
  const sepIndex = lines.findIndex((line, idx) => idx > 0 && line.trim() === '---');
  let headerLines: string[] = [];
  let body = '';
  if (sepIndex >= 0) {
    headerLines = lines.slice(0, sepIndex);
    body = lines.slice(sepIndex + 1).join('\n').trim();
  } else {
    const headingIdx = lines.findIndex((line) => /^\s*##\s+/.test(line));
    if (headingIdx >= 0) {
      headerLines = lines.slice(0, headingIdx);
      body = lines.slice(headingIdx).join('\n').trim();
    } else {
      headerLines = lines;
      body = '';
    }
  }

  const parsed = parseYamlHeader(headerLines);
  const rawTitle = typeof parsed.title === 'string' ? parsed.title.trim() : '';
  if (!rawTitle) return null;

  const rawType = typeof parsed.type === 'string' ? parsed.type.trim().toLowerCase() : '';
  const type = VALID_TYPES.has(rawType as WorkItemType)
    ? (rawType as WorkItemType)
    : undefined;

  const rawPriority =
    typeof parsed.priority === 'string' ? parsed.priority.trim().toLowerCase() : '';
  const priority = VALID_PRIORITIES.has(rawPriority as WorkItemPriority)
    ? (rawPriority as WorkItemPriority)
    : undefined;

  const phase = typeof parsed.phase === 'string' ? parsed.phase.trim() || null : undefined;
  const ownerFiles = toStringList(parsed.ownerFiles ?? parsed.owner_files);
  const dependsOn = toStringList(parsed.dependsOn ?? parsed.depends_on);

  const headerDodTexts = toStringList(parsed.dod);
  const headerDod: DodItem[] = headerDodTexts.map((text) => ({
    text: text.replace(/^\[([ xX])\]\s*/, '').trim(),
    checked: /^\[[xX]\]/.test(text),
  }));
  const bodyDod = extractChecklistFromMarkdown(body);
  const dod = headerDod.length > 0 ? headerDod : bodyDod;

  return {
    title: rawTitle,
    type,
    phase,
    priority,
    ownerFiles,
    dependsOn,
    dod,
    body,
  };
}

export function parseIssueDraftBlocks(markdownText: string): ParsedIssueDraft[] {
  const pattern = /```sovrel-issue-draft\s*\r?\n([\s\S]*?)```/gi;
  const results: ParsedIssueDraft[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(markdownText)) !== null) {
    const parsed = parseIssueDraftBlockBody(match[1] ?? '');
    if (parsed) results.push(parsed);
  }
  return results;
}

export function parsePlainTextIssueDraft(text: string): ParsedIssueDraft | null {
  const trimmed = text.replace(/\r\n/g, '\n').trim();
  if (!trimmed) return null;
  const fenced = parseIssueDraftBlocks(trimmed);
  if (fenced.length > 0) return fenced[0] ?? null;

  const lines = trimmed.split('\n');
  const nonEmptyIdx = lines.findIndex((line) => line.trim().length > 0);
  if (nonEmptyIdx < 0) return null;
  const firstLine = (lines[nonEmptyIdx] ?? '').trim().replace(/^#+\s*/, '');
  if (!firstLine) return null;
  const rest = lines.slice(nonEmptyIdx + 1).join('\n').trim();
  const dod = extractChecklistFromMarkdown(rest);

  return {
    title: firstLine.slice(0, 140),
    ownerFiles: [],
    dependsOn: [],
    dod,
    body: rest,
  };
}

export function parseDeliveryReceiptBlocks(markdownText: string): DeliveryReceiptDraft[] {
  const pattern = /```sovrel-delivery-receipt\s*\r?\n([\s\S]*?)```/gi;
  const results: DeliveryReceiptDraft[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(markdownText)) !== null) {
    const parsed = parseYamlHeader((match[1] ?? '').replace(/\r\n/g, '\n').split('\n'));
    const rawStatus =
      typeof parsed.status === 'string' ? parsed.status.trim().toLowerCase() : 'done';
    const status = VALID_RECEIPT_STATUS.has(rawStatus as DeliveryReceiptDraft['status'])
      ? (rawStatus as DeliveryReceiptDraft['status'])
      : 'done';
    const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
    const checks = toStringList(parsed.checks);
    const branch = typeof parsed.branch === 'string' ? parsed.branch.trim() || undefined : undefined;
    const files = toStringList(parsed.files);
    if (!summary && checks.length === 0) continue;
    results.push({ status, checks, summary, branch, files });
  }
  return results;
}

function escapeYamlScalar(value: string): string {
  const singleLine = value.replace(/\r?\n/g, ' ').trim();
  return JSON.stringify(singleLine);
}

export function formatDeliveryReceiptComment(draft: DeliveryReceiptDraft): string {
  const checks = draft.checks.map((c) => c.trim()).filter(Boolean);
  const files = (draft.files ?? []).map((f) => f.trim()).filter(Boolean);
  const summary = draft.summary.trim();
  const lines: string[] = [
    '### Delivery Receipt',
    `- Status: \`${draft.status}\``,
  ];
  if (draft.branch?.trim()) {
    lines.push(`- Branch: \`${draft.branch.trim()}\``);
  }
  if (checks.length > 0) {
    lines.push(`- Checks Verified: ${checks.join(', ')}`);
  }
  if (files.length > 0) {
    lines.push(`- Files: ${files.join(', ')}`);
  }
  if (summary) {
    lines.push('', summary);
  }
  lines.push('', '```sovrel-delivery-receipt', `status: ${draft.status}`);
  if (draft.branch?.trim()) {
    lines.push(`branch: ${escapeYamlScalar(draft.branch.trim())}`);
  }
  if (checks.length > 0) {
    lines.push(`checks: [${checks.map(escapeYamlScalar).join(', ')}]`);
  }
  if (files.length > 0) {
    lines.push(`files: [${files.map(escapeYamlScalar).join(', ')}]`);
  }
  if (summary) {
    lines.push(`summary: ${escapeYamlScalar(summary)}`);
  }
  lines.push('```');
  return lines.join('\n').trim();
}
