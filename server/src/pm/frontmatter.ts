import { McpSkillsError } from "../mcpSkills/fsFence.js";
import {
  WORK_ITEM_PRIORITIES,
  WORK_ITEM_STATUSES,
  WORK_ITEM_TYPES,
  type DodItem,
  type WorkItemDiagnostic,
  type WorkItemPatch,
  type WorkItemPriority,
  type WorkItemStatus,
  type WorkItemType,
} from "./types.js";

export interface IssueFrontmatter {
  id: string;
  title: string;
  type: WorkItemType;
  phase: string | null;
  status: WorkItemStatus;
  priority: WorkItemPriority;
  ownerFiles: string[];
  dependsOn: string[];
  parentRef: string | null;
  githubIssue: string | null;
  labels: string[];
  milestoneRef: string | null;
  keyResultRefs: string[];
  startDate: string | null;
  dueDate: string | null;
  estimateMinutes: number | null;
  extra: Record<string, string>;
  diagnostics: WorkItemDiagnostic[];
}

export interface ParsedIssueMarkdown {
  meta: IssueFrontmatter;
  body: string;
  dod: DodItem[];
  malformed: boolean;
}

export interface WorkItemRevisionConflictDetails {
  expectedDigest: string | null;
  expectedUpdatedAt: number | null;
  currentDigest: string | null;
  currentUpdatedAt: number | null;
  attemptedPatch: WorkItemPatch;
  currentContent: string | null;
  truncated: boolean;
}

export class WorkItemRevisionConflictError extends McpSkillsError {
  readonly details: WorkItemRevisionConflictDetails;

  constructor(details: WorkItemRevisionConflictDetails) {
    super(
      "WorkItem source changed after it was read; reload before applying this patch",
      409,
      "revision_conflict",
    );
    this.name = "WorkItemRevisionConflictError";
    this.details = details;
  }
}

const KNOWN_STATUSES = new Set<string>(WORK_ITEM_STATUSES);
const KNOWN_TYPES = new Set<string>(WORK_ITEM_TYPES);
const KNOWN_PRIORITIES = new Set<string>(WORK_ITEM_PRIORITIES);

const FRONTMATTER_KEYS = new Set([
  "id",
  "title",
  "type",
  "phase",
  "status",
  "priority",
  "ownerFiles",
  "dependsOn",
  "parentRef",
  "githubIssue",
  "labels",
  "milestoneRef",
  "keyResultRefs",
  "startDate",
  "dueDate",
  "estimateMinutes",
]);

interface TextLine {
  text: string;
  content: string;
  eol: string;
  start: number;
  end: number;
}

interface FrontmatterWindow {
  lines: TextLine[];
  closeIndex: number;
  eol: string;
}

interface KeySpan {
  start: number;
  end: number;
  inlineValue: string;
}

function splitTextLines(value: string): TextLine[] {
  const lines: TextLine[] = [];
  const pattern = /\r\n|\n|\r/g;
  let lineStart = 0;
  for (let match = pattern.exec(value); match; match = pattern.exec(value)) {
    const end = match.index + match[0].length;
    lines.push({
      text: value.slice(lineStart, end),
      content: value.slice(lineStart, match.index),
      eol: match[0],
      start: lineStart,
      end,
    });
    lineStart = end;
  }
  if (lineStart < value.length) {
    lines.push({
      text: value.slice(lineStart),
      content: value.slice(lineStart),
      eol: "",
      start: lineStart,
      end: value.length,
    });
  }
  return lines;
}

function findFrontmatterWindow(raw: string): FrontmatterWindow | null {
  const lines = splitTextLines(raw);
  if (lines.length === 0 || lines[0]!.content.replace(/^\uFEFF/, "").trim() !== "---") {
    return null;
  }
  let closeIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.content.trim() === "---") {
      closeIndex = i;
      break;
    }
  }
  if (closeIndex < 0) {
    return null;
  }
  return {
    lines,
    closeIndex,
    eol: lines[0]!.eol || lines[closeIndex]!.eol || "\n",
  };
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return trimmed;
}

function splitInlineComment(raw: string): { value: string; suffix: string } {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\" && quote === '"') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "#" && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return {
        value: raw.slice(0, i).trimEnd(),
        suffix: raw.slice(i === 0 ? 0 : i - 1),
      };
    }
  }
  return { value: raw.trim(), suffix: "" };
}

function parseNullableString(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const val = stripQuotes(splitInlineComment(raw).value);
  if (!val || val.toLowerCase() === "null" || val === "~") return null;
  return val;
}

function parseInlineArray(raw: string): string[] {
  const trimmed = splitInlineComment(raw).value.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];

  const values: string[] = [];
  let start = 0;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < inner.length; i++) {
    const char = inner[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\" && quote === '"') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char !== ",") continue;
    const value = stripQuotes(inner.slice(start, i));
    if (value) values.push(value);
    start = i + 1;
  }
  const tail = stripQuotes(inner.slice(start));
  if (tail) values.push(tail);
  return values;
}

function parseInteger(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const value = stripQuotes(splitInlineComment(raw).value);
  if (!value || value.toLowerCase() === "null" || value === "~") return null;
  if (!/^[-+]?\d+$/.test(value)) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function yamlScalar(value: string | null): string {
  if (value === null || value === "") return "null";
  if (/[:#\[\]{}&*!|>'"@`\n]/.test(value) || value === "null" || value === "true" || value === "false") {
    return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return value;
}

function frontmatterError(message: string): McpSkillsError {
  return new McpSkillsError(message, 400, "unsupported_schema_version");
}

export function isKnownWorkItemStatus(value: string): value is WorkItemStatus {
  return KNOWN_STATUSES.has(value);
}

export function isKnownWorkItemType(value: string): value is WorkItemType {
  return KNOWN_TYPES.has(value);
}

export function isKnownWorkItemPriority(value: string): value is WorkItemPriority {
  return KNOWN_PRIORITIES.has(value);
}

export function validateIsoDate(value: string): boolean {
  const calendar = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (calendar) {
    const year = Number(calendar[1]);
    const month = Number(calendar[2]);
    const day = Number(calendar[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    return (
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day
    );
  }

  const instant =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(
      value,
    );
  if (!instant) return false;
  const datePart = `${instant[1]}-${instant[2]}-${instant[3]}`;
  if (!validateIsoDate(datePart)) return false;
  const hour = Number(instant[4]);
  const minute = Number(instant[5]);
  const second = instant[6] === undefined ? 0 : Number(instant[6]);
  const offsetHour = instant[7] === undefined ? 0 : Number(instant[7]);
  const offsetMinute = instant[8] === undefined ? 0 : Number(instant[8]);
  return (
    hour >= 0 &&
    hour <= 23 &&
    minute >= 0 &&
    minute <= 59 &&
    second >= 0 &&
    second <= 59 &&
    offsetHour >= 0 &&
    offsetHour <= 23 &&
    offsetMinute >= 0 &&
    offsetMinute <= 59
  );
}

export function extractDodChecklist(body: string): DodItem[] {
  const items: DodItem[] = [];
  for (const [text] of body.matchAll(/^[\t ]*[-*][\t ]+\[([ xX])\][\t ]+(.+?)[\t ]*$/gm)) {
    const match = /^[\t ]*[-*][\t ]+\[([ xX])\][\t ]+(.+?)[\t ]*$/.exec(text);
    if (!match) continue;
    items.push({
      checked: match[1]!.toLowerCase() === "x",
      text: match[2]!,
    });
  }
  return items;
}

export function toggleDodCheckboxInBody(body: string, index: number, checked: boolean): string {
  const lines = splitTextLines(body);
  let current = -1;
  for (const line of lines) {
    const match = /^([\t ]*[-*][\t ]+\[)([ xX])(\][\t ]+.+)$/.exec(line.content);
    if (!match) continue;
    current++;
    if (current !== index) continue;
    line.content = `${match[1]}${checked ? "x" : " "}${match[3]}`;
    line.text = `${line.content}${line.eol}`;
    return lines.map((entry) => entry.text).join("");
  }
  return body;
}

export function replaceDodSectionInBody(body: string, dod: readonly DodItem[]): string {
  const lines = splitTextLines(body);
  const rendered = dod.map((item) => `- [${item.checked ? "x" : " "}] ${item.text}`);
  const firstIdx = lines.findIndex((line) =>
    /^[\t ]*[-*][\t ]+\[([ xX])\][\t ]+/.test(line.content),
  );
  const eol = body.match(/\r\n|\n|\r/)?.[0] ?? "\n";

  if (firstIdx < 0) {
    if (rendered.length === 0) return body;
    const separator = body.length === 0 ? "" : /(?:\r\n|\n|\r)$/.test(body) ? eol : `${eol}${eol}`;
    const trailing = /(?:\r\n|\n|\r)$/.test(body) ? eol : "";
    return `${body}${separator}## Acceptance Criteria (DoD)${eol}${rendered.join(eol)}${trailing}`;
  }

  let lastIdx = firstIdx;
  while (
    lastIdx + 1 < lines.length &&
    /^[\t ]*[-*][\t ]+\[([ xX])\][\t ]+/.test(lines[lastIdx + 1]!.content)
  ) {
    lastIdx++;
  }
  const oldLast = lines[lastIdx]!;
  const replacement = rendered.map((text, index) => {
    const line: TextLine = {
      content: text,
      eol: index === rendered.length - 1 ? oldLast.eol : eol,
      text: `${text}${index === rendered.length - 1 ? oldLast.eol : eol}`,
      start: 0,
      end: 0,
    };
    return line;
  });
  lines.splice(firstIdx, lastIdx - firstIdx + 1, ...replacement);
  return lines.map((line) => line.text).join("");
}

function collectKeySpans(lines: readonly TextLine[], closeIndex: number): Map<string, KeySpan> {
  const spans = new Map<string, KeySpan>();
  for (let i = 1; i < closeIndex; i++) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i]!.content);
    if (!match) continue;
    let end = i + 1;
    while (end < closeIndex && /^[ \t]+/.test(lines[end]!.content)) {
      end++;
    }
    spans.set(match[1]!, {
      start: i,
      end,
      inlineValue: match[2] ?? "",
    });
  }
  return spans;
}

function renderKeyLines(key: string, value: string | readonly string[], suffix: string): string[] {
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${key}: []${suffix}`];
    return [`${key}:${suffix}`, ...value.map((entry) => `  - ${yamlScalar(entry)}`)];
  }
  return [`${key}: ${value}${suffix}`];
}

function replaceFrontmatterKey(raw: string, key: string, value: string | readonly string[]): string {
  const window = findFrontmatterWindow(raw);
  if (!window) throw frontmatterError("Markdown frontmatter is missing or malformed");
  const spans = collectKeySpans(window.lines, window.closeIndex);
  const span = spans.get(key);
  const suffix = span ? splitInlineComment(span.inlineValue).suffix : "";
  const replacement = renderKeyLines(key, value, suffix);
  const replacementLines = replacement.map((content) => {
    const text = `${content}${window.eol}`;
    return { text, content, eol: window.eol, start: 0, end: 0 };
  });

  if (span) {
    window.lines.splice(span.start, span.end - span.start, ...replacementLines);
  } else {
    window.lines.splice(window.closeIndex, 0, ...replacementLines);
  }
  return window.lines.map((line) => line.text).join("");
}

function replaceMarkdownBody(raw: string, body: string): string {
  const window = findFrontmatterWindow(raw);
  if (!window) throw frontmatterError("Markdown frontmatter is missing or malformed");
  const close = window.lines[window.closeIndex]!;
  const tail = raw.slice(close.end);
  const leading = /^(?:[ \t]*(?:\r\n|\n|\r))*/.exec(tail)?.[0] ?? "";
  return `${raw.slice(0, close.end)}${leading}${body}`;
}

function patchMarkdownBody(raw: string, mutate: (body: string) => string): string {
  const window = findFrontmatterWindow(raw);
  if (!window) throw frontmatterError("Markdown frontmatter is missing or malformed");
  const close = window.lines[window.closeIndex]!;
  const prefix = raw.slice(0, close.end);
  return `${prefix}${mutate(raw.slice(close.end))}`;
}

function scalarValue(value: string | null): string {
  return yamlScalar(value);
}

export function patchIssueMarkdown(raw: string, patch: WorkItemPatch): string {
  let next = raw;

  if (patch.title !== undefined) {
    next = replaceFrontmatterKey(next, "title", yamlScalar(patch.title));
  }
  if (patch.type !== undefined) {
    next = replaceFrontmatterKey(next, "type", patch.type);
  }
  if (patch.phase !== undefined) {
    next = replaceFrontmatterKey(next, "phase", scalarValue(patch.phase));
  }
  if (patch.status !== undefined) {
    next = replaceFrontmatterKey(next, "status", patch.status);
  }
  if (patch.priority !== undefined) {
    next = replaceFrontmatterKey(next, "priority", patch.priority);
  }
  if (patch.ownerFiles !== undefined) {
    next = replaceFrontmatterKey(next, "ownerFiles", patch.ownerFiles);
  }
  if (patch.dependsOn !== undefined) {
    next = replaceFrontmatterKey(next, "dependsOn", patch.dependsOn);
  }
  if (patch.parentRef !== undefined) {
    next = replaceFrontmatterKey(next, "parentRef", scalarValue(patch.parentRef));
  }
  if (patch.githubIssue !== undefined) {
    next = replaceFrontmatterKey(next, "githubIssue", scalarValue(patch.githubIssue));
  }
  if (patch.labels !== undefined) {
    next = replaceFrontmatterKey(next, "labels", patch.labels);
  }
  if (patch.milestoneRef !== undefined) {
    next = replaceFrontmatterKey(next, "milestoneRef", scalarValue(patch.milestoneRef));
  }
  if (patch.keyResultRefs !== undefined) {
    next = replaceFrontmatterKey(next, "keyResultRefs", patch.keyResultRefs);
  }
  if (patch.startDate !== undefined) {
    next = replaceFrontmatterKey(next, "startDate", scalarValue(patch.startDate));
  }
  if (patch.dueDate !== undefined) {
    next = replaceFrontmatterKey(next, "dueDate", scalarValue(patch.dueDate));
  }
  if (patch.estimateMinutes !== undefined) {
    next = replaceFrontmatterKey(
      next,
      "estimateMinutes",
      patch.estimateMinutes === null ? "null" : String(patch.estimateMinutes),
    );
  }

  if (patch.body !== undefined) {
    next = replaceMarkdownBody(next, patch.body);
  }
  const dod = patch.dod;
  if (dod !== undefined) {
    next = patchMarkdownBody(next, (body) => replaceDodSectionInBody(body, dod));
  } else {
    const dodIndex = patch.dodIndex;
    const dodChecked = patch.dodChecked;
    if (typeof dodIndex === "number" && typeof dodChecked === "boolean") {
    next = patchMarkdownBody(next, (body) =>
      toggleDodCheckboxInBody(body, dodIndex, dodChecked),
    );
    }
  }
  return next;
}

export function appendCommentToMarkdown(raw: string, comment: string): string {
  const window = findFrontmatterWindow(raw);
  if (!window) throw frontmatterError("Markdown frontmatter is missing or malformed");
  const close = window.lines[window.closeIndex]!;
  const body = raw.slice(close.end);
  const hasNotes = /^(?:#{1,6})[ \t]+Notes\b/im.test(body);
  const block = `${hasNotes ? "" : `## Notes${window.eol}${window.eol}`}${comment}`;
  const hadTrailingEol = /(?:\r\n|\n|\r)$/.test(raw);
  const separator = hadTrailingEol ? window.eol : `${window.eol}${window.eol}`;
  return `${raw}${separator}${block}${hadTrailingEol ? window.eol : ""}`;
}

export function parseIssueMarkdown(
  raw: string,
  fallbackId: string,
  fallbackTitle: string,
): ParsedIssueMarkdown {
  const meta: IssueFrontmatter = {
    id: fallbackId,
    title: fallbackTitle,
    type: "feature",
    phase: null,
    status: "backlog",
    priority: "p2",
    ownerFiles: [],
    dependsOn: [],
    parentRef: null,
    githubIssue: null,
    labels: [],
    milestoneRef: null,
    keyResultRefs: [],
    startDate: null,
    dueDate: null,
    estimateMinutes: null,
    extra: {},
    diagnostics: [],
  };

  let body = raw;
  let malformed = false;
  const window = findFrontmatterWindow(raw);

  if (window) {
    const lines = window.lines;
    body = raw.slice(lines[window.closeIndex]!.end).replace(/^(?:[ \t]*\r?\n)/, "");
    let currentListKey:
      | "ownerFiles"
      | "dependsOn"
      | "labels"
      | "keyResultRefs"
      | null = null;

    for (let i = 1; i < window.closeIndex; i++) {
      const line = lines[i]!.content;
      if (!line.trim() || line.trim().startsWith("#")) continue;
      const listMatch = /^\s*-\s+(.+?)\s*$/.exec(line);
      if (listMatch && currentListKey) {
        meta[currentListKey].push(stripQuotes(splitInlineComment(listMatch[1]!).value));
        continue;
      }
      if (/^[ \t]+/.test(line)) {
        // Nested/multi-line YAML owned by an unrelated key is intentionally opaque.
        currentListKey = null;
        continue;
      }
      const kvMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!kvMatch) {
        malformed = true;
        currentListKey = null;
        continue;
      }
      const key = kvMatch[1]!;
      const rawVal = kvMatch[2] ?? "";
      currentListKey = null;

      if (
        key === "ownerFiles" ||
        key === "dependsOn" ||
        key === "labels" ||
        key === "keyResultRefs"
      ) {
        if (!rawVal.trim()) {
          currentListKey = key;
        } else if (rawVal.trim().startsWith("[")) {
          meta[key] = parseInlineArray(rawVal);
        } else if (rawVal.trim() !== "null") {
          meta[key] = [parseNullableString(rawVal) ?? ""];
        }
        continue;
      }

      const val = parseNullableString(rawVal);
      if (key === "id" && val) meta.id = val;
      else if (key === "title" && val) meta.title = val;
      else if (key === "type" && val) {
        if (isKnownWorkItemType(val)) meta.type = val;
        else {
          meta.diagnostics.push({
            code: "unknown_type",
            field: "type",
            value: val,
            message: `Unknown WorkItem type preserved in source: ${val}`,
          });
        }
      } else if (key === "phase") meta.phase = val;
      else if (key === "status" && val) {
        if (isKnownWorkItemStatus(val)) meta.status = val;
        else {
          meta.diagnostics.push({
            code: "unknown_status",
            field: "status",
            value: val,
            message: `Unknown WorkItem status preserved in source: ${val}`,
          });
        }
      } else if (key === "priority" && val && isKnownWorkItemPriority(val)) {
        meta.priority = val;
      } else if (key === "parentRef") meta.parentRef = val;
      else if (key === "githubIssue") meta.githubIssue = val;
      else if (key === "milestoneRef") meta.milestoneRef = val;
      else if (key === "startDate") meta.startDate = val;
      else if (key === "dueDate") meta.dueDate = val;
      else if (key === "estimateMinutes") meta.estimateMinutes = parseInteger(rawVal);
      else if (!FRONTMATTER_KEYS.has(key) && val !== null) meta.extra[key] = val;
    }
  } else if (raw.split(/\r\n|\n|\r/, 1)[0]?.replace(/^\uFEFF/, "").trim() === "---") {
    malformed = true;
  } else {
    const heading = /^#\s+(.+)$/m.exec(raw);
    if (heading?.[1]) meta.title = heading[1].trim();
  }

  if (malformed) {
    meta.diagnostics.push({
      code: "malformed_frontmatter",
      field: "frontmatter",
      value: null,
      message: "Malformed or unclosed Markdown frontmatter",
    });
  }

  return {
    meta,
    body,
    dod: extractDodChecklist(body),
    malformed,
  };
}

function formatStringList(key: string, items: readonly string[]): string[] {
  if (items.length === 0) return [`${key}: []`];
  return [`${key}:`, ...items.map((item) => `  - ${yamlScalar(item)}`)];
}

export function serializeIssueMarkdown(meta: IssueFrontmatter, body: string): string {
  const fm: string[] = [
    "---",
    `id: ${yamlScalar(meta.id)}`,
    `title: ${yamlScalar(meta.title)}`,
    `type: ${meta.type}`,
    `phase: ${yamlScalar(meta.phase)}`,
    `status: ${meta.status}`,
    `priority: ${meta.priority}`,
    ...formatStringList("ownerFiles", meta.ownerFiles),
    ...formatStringList("dependsOn", meta.dependsOn),
    `parentRef: ${yamlScalar(meta.parentRef)}`,
    `githubIssue: ${yamlScalar(meta.githubIssue)}`,
    ...formatStringList("labels", meta.labels),
  ];

  if (meta.milestoneRef !== null) fm.push(`milestoneRef: ${yamlScalar(meta.milestoneRef)}`);
  if (meta.keyResultRefs.length > 0) {
    fm.push(...formatStringList("keyResultRefs", meta.keyResultRefs));
  }
  if (meta.startDate !== null) fm.push(`startDate: ${yamlScalar(meta.startDate)}`);
  if (meta.dueDate !== null) fm.push(`dueDate: ${yamlScalar(meta.dueDate)}`);
  if (meta.estimateMinutes !== null) fm.push(`estimateMinutes: ${meta.estimateMinutes}`);

  for (const [k, v] of Object.entries(meta.extra)) {
    fm.push(`${k}: ${yamlScalar(v)}`);
  }
  fm.push("---");

  const cleanBody = body.replace(/^\r?\n+/, "").trimEnd();
  return `${fm.join("\n")}\n\n${cleanBody ? `${cleanBody}\n` : ""}`;
}
