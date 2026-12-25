import type { RecapDocumentStatus, RecapPeriodKind } from "./store.js";
import type { RecapScopeMode } from "./types.js";

export const RECAP_GENERATED_START = "<!-- sovrel:recap:generated:start -->";
export const RECAP_GENERATED_END = "<!-- sovrel:recap:generated:end -->";

const SAFE_IDENTITY_KEY_RE = /^[a-z0-9-]+:[^\s()<>]+:[^\s()<>]+$/i;
const MAX_DIFF_CELLS = 250_000;

export interface RecapFrontmatter {
  period: string;
  periodKind: RecapPeriodKind;
  timeZone: string;
  cutoverHour: number;
  scopeMode: RecapScopeMode;
  status: RecapDocumentStatus;
  revision: number;
  executor: string;
  hosts: string[];
  childPeriods?: string[];
  missingChildPeriods?: string[];
  generatedAt: string;
}

export interface ExtractedRecapRegions {
  frontmatterRaw: string | null;
  generatedBody: string;
  notesBody: string;
  conflict: boolean;
  conflictReason?: string;
}

export interface RecapDiffLine {
  type: "context" | "add" | "remove";
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface RecapLineDiff {
  lines: RecapDiffLine[];
  added: number;
  removed: number;
  truncated: boolean;
}

function yamlScalar(value: string | number): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  const clean = String(value).replace(/[\u0000-\u001f\u007f]/g, " ");
  if (/^[A-Za-z0-9._/:+-]+$/.test(clean) && !/^(true|false|null|~)$/i.test(clean)) {
    return clean;
  }
  return JSON.stringify(clean);
}

/** Remove embedded recap region markers so untrusted content cannot corrupt structure. */
export function stripRecapMarkers(text: string): string {
  return text
    .replaceAll(RECAP_GENERATED_START, "")
    .replaceAll(RECAP_GENERATED_END, "");
}

export function composeRecapMarkdown(input: {
  frontmatter: RecapFrontmatter;
  generatedBody: string;
  notesBody: string;
}): string {
  const fm = input.frontmatter;
  const hostItems = fm.hosts.map((host) => yamlScalar(host)).join(", ");
  const frontmatterBlock = [
    "---",
    `period: ${yamlScalar(fm.period)}`,
    `periodKind: ${yamlScalar(fm.periodKind)}`,
    `timeZone: ${yamlScalar(fm.timeZone)}`,
    `cutoverHour: ${yamlScalar(fm.cutoverHour)}`,
    `scopeMode: ${yamlScalar(fm.scopeMode)}`,
    `status: ${yamlScalar(fm.status)}`,
    `revision: ${yamlScalar(fm.revision)}`,
    `executor: ${yamlScalar(fm.executor)}`,
    `hosts: [${hostItems}]`,
    ...(fm.childPeriods !== undefined
      ? [`childPeriods: [${fm.childPeriods.map((period) => yamlScalar(period)).join(", ")}]`]
      : []),
    ...(fm.missingChildPeriods !== undefined
      ? [`missingChildPeriods: [${fm.missingChildPeriods.map((period) => yamlScalar(period)).join(", ")}]`]
      : []),
    `generatedAt: ${yamlScalar(fm.generatedAt)}`,
    "---",
  ].join("\n");

  const safeGenerated = stripRecapMarkers(input.generatedBody.replace(/\r\n?/g, "\n")).trim();
  const safeNotes = stripRecapMarkers(input.notesBody.replace(/\r\n?/g, "\n")).trim();
  const parts = [
    frontmatterBlock,
    "",
    RECAP_GENERATED_START,
    ...(safeGenerated ? [safeGenerated] : []),
    RECAP_GENERATED_END,
  ];
  if (safeNotes) {
    parts.push("", safeNotes);
  }
  return `${parts.join("\n")}\n`;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let offset = 0;
  while (offset <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, offset);
    if (idx === -1) break;
    count += 1;
    offset = idx + needle.length;
  }
  return count;
}

export function extractRecapRegions(markdown: string): ExtractedRecapRegions {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  let frontmatterRaw: string | null = null;
  let body = normalized;
  if (normalized.startsWith("---\n")) {
    const endFence = normalized.indexOf("\n---\n", 4);
    if (endFence !== -1) {
      frontmatterRaw = normalized.slice(4, endFence);
      body = normalized.slice(endFence + 5);
    }
  }

  const startCount = countOccurrences(body, RECAP_GENERATED_START);
  const endCount = countOccurrences(body, RECAP_GENERATED_END);
  if (startCount === 0 && endCount === 0) {
    return { frontmatterRaw, generatedBody: body.trim(), notesBody: "", conflict: false };
  }
  if (startCount !== 1 || endCount !== 1) {
    return {
      frontmatterRaw,
      generatedBody: body.trim(),
      notesBody: "",
      conflict: true,
      conflictReason: "duplicate_or_missing_markers",
    };
  }
  const startIdx = body.indexOf(RECAP_GENERATED_START);
  const endIdx = body.indexOf(RECAP_GENERATED_END);
  if (endIdx < startIdx) {
    return {
      frontmatterRaw,
      generatedBody: body.trim(),
      notesBody: "",
      conflict: true,
      conflictReason: "reordered_markers",
    };
  }

  const before = body.slice(0, startIdx).trim();
  const generatedBody = body.slice(startIdx + RECAP_GENERATED_START.length, endIdx).trim();
  const after = body.slice(endIdx + RECAP_GENERATED_END.length).trim();
  const notesBody = [before, after].filter(Boolean).join("\n\n");
  return { frontmatterRaw, generatedBody, notesBody, conflict: false };
}

export function isSafeRecapIdentityKey(identityKey: string): boolean {
  const trimmed = identityKey.trim();
  if (!trimmed || trimmed.length > 512) return false;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  if (/^(javascript|data|vbscript|file):/i.test(trimmed)) return false;
  return SAFE_IDENTITY_KEY_RE.test(trimmed);
}

export function formatRecapSessionLink(label: string, identityKey: string): string {
  const safeLabel = label
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\[\]\\]/g, " ")
    .trim()
    .slice(0, 120) || "Session";
  const cleanKey = identityKey.trim();
  if (!isSafeRecapIdentityKey(cleanKey)) return safeLabel;
  return `[${safeLabel}](sovrel://session/${cleanKey})`;
}

export function computeLineDiff(before: string, after: string, maxLines = 400): RecapLineDiff {
  const oldLines = before ? before.replace(/\r\n?/g, "\n").split("\n") : [];
  const newLines = after ? after.replace(/\r\n?/g, "\n").split("\n") : [];

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);
  const lines: RecapDiffLine[] = [];
  let added = 0;
  let removed = 0;
  let truncated = false;

  const push = (entry: RecapDiffLine) => {
    if (entry.type === "add") added += 1;
    else if (entry.type === "remove") removed += 1;
    if (lines.length < maxLines) lines.push(entry);
    else truncated = true;
  };

  for (let i = 0; i < prefix; i += 1) {
    push({ type: "context", text: oldLines[i]!, oldLine: i + 1, newLine: i + 1 });
  }

  if (midOld.length * midNew.length <= MAX_DIFF_CELLS) {
    const m = midOld.length;
    const n = midNew.length;
    const dp = new Uint16Array((m + 1) * (n + 1));
    const width = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i * width + j] =
          midOld[i] === midNew[j]
            ? (dp[(i + 1) * width + (j + 1)] ?? 0) + 1
            : Math.max(dp[(i + 1) * width + j] ?? 0, dp[i * width + (j + 1)] ?? 0);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m || j < n) {
      if (i < m && j < n && midOld[i] === midNew[j]) {
        push({ type: "context", text: midOld[i]!, oldLine: prefix + i + 1, newLine: prefix + j + 1 });
        i += 1;
        j += 1;
      } else if (i < m && (j === n || (dp[(i + 1) * width + j] ?? 0) >= (dp[i * width + (j + 1)] ?? 0))) {
        push({ type: "remove", text: midOld[i]!, oldLine: prefix + i + 1 });
        i += 1;
      } else {
        push({ type: "add", text: midNew[j]!, newLine: prefix + j + 1 });
        j += 1;
      }
    }
  } else {
    midOld.forEach((text, idx) => push({ type: "remove", text, oldLine: prefix + idx + 1 }));
    midNew.forEach((text, idx) => push({ type: "add", text, newLine: prefix + idx + 1 }));
  }

  for (let s = 0; s < suffix; s += 1) {
    const oldIdx = oldLines.length - suffix + s;
    const newIdx = newLines.length - suffix + s;
    push({ type: "context", text: oldLines[oldIdx]!, oldLine: oldIdx + 1, newLine: newIdx + 1 });
  }

  return { lines, added, removed, truncated };
}
