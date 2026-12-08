import {
  WORK_ITEM_PRIORITIES,
  WORK_ITEM_STATUSES,
  WORK_ITEM_TYPES,
  type DodItem,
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
  extra: Record<string, string>;
}

export interface ParsedIssueMarkdown {
  meta: IssueFrontmatter;
  body: string;
  dod: DodItem[];
  malformed: boolean;
}

const KNOWN_STATUSES = new Set<string>(WORK_ITEM_STATUSES);
const KNOWN_TYPES = new Set<string>(WORK_ITEM_TYPES);
const KNOWN_PRIORITIES = new Set<string>(WORK_ITEM_PRIORITIES);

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

function parseNullableString(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const val = stripQuotes(raw);
  if (!val || val.toLowerCase() === "null" || val === "~") return null;
  return val;
}

function parseInlineArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  return inner
    .split(",")
    .map((entry) => stripQuotes(entry))
    .filter(Boolean);
}

function yamlScalar(value: string | null): string {
  if (value === null || value === "") return "null";
  if (/[:#\[\]{}&*!|>'",@`\n]/.test(value) || value === "null" || value === "true" || value === "false") {
    return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return value;
}

export function extractDodChecklist(body: string): DodItem[] {
  const lines = body.split(/\r?\n/);
  const items: DodItem[] = [];
  for (const line of lines) {
    const match = /^\s*[-*]\s+\[([ xX])\]\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    items.push({
      checked: match[1]!.toLowerCase() === "x",
      text: match[2]!,
    });
  }
  return items;
}

export function toggleDodCheckboxInBody(body: string, index: number, checked: boolean): string {
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = body.split(/\r?\n/);
  let current = -1;
  for (let i = 0; i < lines.length; i++) {
    const match = /^(\s*[-*]\s+\[)([ xX])(\]\s+.+)$/.exec(lines[i]!);
    if (!match) continue;
    current++;
    if (current === index) {
      lines[i] = `${match[1]}${checked ? "x" : " "}${match[3]}`;
      return lines.join(eol);
    }
  }
  return body;
}

export function replaceDodSectionInBody(body: string, dod: readonly DodItem[]): string {
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = body.split(/\r?\n/);
  const rendered = dod.map((item) => `- [${item.checked ? "x" : " "}] ${item.text}`);
  const firstIdx = lines.findIndex((line) => /^\s*[-*]\s+\[([ xX])\]\s+/.test(line));
  if (firstIdx < 0) {
    if (rendered.length === 0) return body;
    const prefix = body.trimEnd();
    return `${prefix ? `${prefix}${eol}${eol}` : ""}## Acceptance Criteria (DoD)${eol}${rendered.join(eol)}${eol}`;
  }
  let lastIdx = firstIdx;
  while (lastIdx + 1 < lines.length && /^\s*[-*]\s+\[([ xX])\]\s+/.test(lines[lastIdx + 1]!)) {
    lastIdx++;
  }
  const before = lines.slice(0, firstIdx);
  const after = lines.slice(lastIdx + 1);
  return [...before, ...rendered, ...after].join(eol);
}

export function parseIssueMarkdown(
  raw: string,
  fallbackId: string,
  fallbackTitle: string,
): ParsedIssueMarkdown {
  const lines = raw.split(/\r?\n/);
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
    extra: {},
  };

  let body = raw;
  let malformed = false;

  if (lines[0]?.trim() === "---") {
    let endIdx = -1;
    for (let i = 1; i < lines.length; i++) {
      if (lines[i]?.trim() === "---") {
        endIdx = i;
        break;
      }
    }
    if (endIdx < 0) {
      malformed = true;
    } else {
      const fmLines = lines.slice(1, endIdx);
      body = lines.slice(endIdx + 1).join("\n").replace(/^\r?\n/, "");
      let currentListKey: "ownerFiles" | "dependsOn" | "labels" | null = null;
      for (const line of fmLines) {
        if (!line.trim() || line.trim().startsWith("#")) continue;
        const listMatch = /^\s*-\s+(.+?)\s*$/.exec(line);
        if (listMatch && currentListKey) {
          meta[currentListKey].push(stripQuotes(listMatch[1]!));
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

        if (key === "ownerFiles" || key === "dependsOn" || key === "labels") {
          if (!rawVal.trim()) {
            currentListKey = key;
          } else if (rawVal.trim().startsWith("[")) {
            meta[key] = parseInlineArray(rawVal);
          } else if (rawVal.trim() !== "null") {
            meta[key] = [stripQuotes(rawVal)];
          }
          continue;
        }

        const val = parseNullableString(rawVal);
        if (key === "id" && val) meta.id = val;
        else if (key === "title" && val) meta.title = val;
        else if (key === "type" && val && KNOWN_TYPES.has(val)) meta.type = val as WorkItemType;
        else if (key === "phase") meta.phase = val;
        else if (key === "status" && val && KNOWN_STATUSES.has(val)) {
          meta.status = val as WorkItemStatus;
        } else if (key === "priority" && val && KNOWN_PRIORITIES.has(val)) {
          meta.priority = val as WorkItemPriority;
        } else if (key === "parentRef") meta.parentRef = val;
        else if (key === "githubIssue") meta.githubIssue = val;
        else if (val !== null) meta.extra[key] = val;
      }
    }
  } else {
    const heading = /^#\s+(.+)$/m.exec(raw);
    if (heading?.[1]) {
      meta.title = heading[1].trim();
    }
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

  for (const [k, v] of Object.entries(meta.extra)) {
    fm.push(`${k}: ${yamlScalar(v)}`);
  }
  fm.push("---");

  const cleanBody = body.replace(/^\r?\n+/, "").trimEnd();
  return `${fm.join("\n")}\n\n${cleanBody ? `${cleanBody}\n` : ""}`;
}
