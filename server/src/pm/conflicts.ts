import type { OwnerFileConflict, WorkItemStatus } from "./types.js";

const GLOB_META = /[*?]/;

export function normalizeOwnerPath(pattern: string): string {
  return pattern
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+/g, "/")
    .replace(/\/+$/, "");
}

function hasGlobMeta(segment: string): boolean {
  return GLOB_META.test(segment);
}

function segmentMatch(patternSeg: string, targetSeg: string): boolean {
  if (patternSeg === targetSeg) return true;
  // Convert small wildcards (* / ?) on a single segment cleanly with bounded char classes.
  let regexSrc = "^";
  for (let i = 0; i < patternSeg.length; i++) {
    const ch = patternSeg[i]!;
    if (ch === "*") {
      regexSrc += "[^/]*";
    } else if (ch === "?") {
      regexSrc += "[^/]";
    } else {
      regexSrc += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  regexSrc += "$";
  return new RegExp(regexSrc).test(targetSeg);
}

function segmentsCanOverlap(aSegs: string[], bSegs: string[]): boolean {
  const memo = new Map<string, boolean>();

  const dfs = (i: number, j: number): boolean => {
    const key = `${i}:${j}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    let res = false;
    if (i === aSegs.length && j === bSegs.length) {
      res = true;
    } else if (aSegs[i] === "**") {
      // `**` matches zero or more path segments against the partner pattern.
      res = dfs(i + 1, j) || (j < bSegs.length && dfs(i, j + 1));
    } else if (bSegs[j] === "**") {
      res = dfs(i, j + 1) || (i < aSegs.length && dfs(i + 1, j));
    } else if (i < aSegs.length && j < bSegs.length) {
      const a = aSegs[i]!;
      const b = bSegs[j]!;
      const pairMatch =
        hasGlobMeta(a) || hasGlobMeta(b)
          ? (hasGlobMeta(a) && segmentMatch(a, b)) ||
            (hasGlobMeta(b) && segmentMatch(b, a)) ||
            (hasGlobMeta(a) && hasGlobMeta(b))
          : a === b;
      res = pairMatch && dfs(i + 1, j + 1);
    }

    memo.set(key, res);
    return res;
  };

  return dfs(0, 0);
}

/**
 * Determine whether two repository `ownerFiles` patterns can touch overlapping files.
 * Supports exact paths, directory prefixes (`server/src/pm` vs `server/src/pm/types.ts`),
 * and single/multi-segment globs (`*`, `?`, `**`).
 */
export function classifyOwnerPatternOverlap(
  leftRaw: string,
  rightRaw: string,
): "exact" | "prefix" | "glob" | null {
  const left = normalizeOwnerPath(leftRaw);
  const right = normalizeOwnerPath(rightRaw);
  if (!left || !right) return null;

  if (left === right) return "exact";

  const leftHasGlob = hasGlobMeta(left);
  const rightHasGlob = hasGlobMeta(right);

  if (!leftHasGlob && !rightHasGlob) {
    if (right.startsWith(`${left}/`) || left.startsWith(`${right}/`)) {
      return "prefix";
    }
    return null;
  }

  const leftSegs = left.split("/");
  const rightSegs = right.split("/");
  if (segmentsCanOverlap(leftSegs, rightSegs)) {
    return "glob";
  }

  // Also flag when a concrete directory prefix owns a sub-tree inside which a glob operates,
  // or a `dir/**` wildcard contains a concrete directory root.
  if (!leftHasGlob) {
    const rightPrefix = rightSegs.slice(0, rightSegs.findIndex(hasGlobMeta)).join("/");
    if (rightPrefix && (rightPrefix === left || rightPrefix.startsWith(`${left}/`))) {
      return "prefix";
    }
  }
  if (!rightHasGlob) {
    const leftPrefix = leftSegs.slice(0, leftSegs.findIndex(hasGlobMeta)).join("/");
    if (leftPrefix && (leftPrefix === right || leftPrefix.startsWith(`${right}/`))) {
      return "prefix";
    }
  }

  return null;
}

export interface ConflictCandidateItem {
  ref: string;
  title: string;
  status?: WorkItemStatus;
  ownerFiles: string[];
}

export function detectOwnerFileConflicts(
  items: readonly ConflictCandidateItem[],
  options: { excludeStatuses?: readonly WorkItemStatus[] } = {},
): OwnerFileConflict[] {
  const excluded = new Set<WorkItemStatus>(options.excludeStatuses ?? ["done"]);
  const active = items.filter((item) => !item.status || !excluded.has(item.status));
  const conflicts: OwnerFileConflict[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < active.length; i++) {
    const left = active[i]!;
    for (let j = i + 1; j < active.length; j++) {
      const right = active[j]!;
      for (const leftPattern of left.ownerFiles) {
        for (const rightPattern of right.ownerFiles) {
          const reason = classifyOwnerPatternOverlap(leftPattern, rightPattern);
          if (!reason) continue;
          const dedupKey = `${left.ref}::${right.ref}::${normalizeOwnerPath(leftPattern)}::${normalizeOwnerPath(rightPattern)}`;
          if (seen.has(dedupKey)) continue;
          seen.add(dedupKey);
          conflicts.push({
            leftRef: left.ref,
            leftTitle: left.title,
            rightRef: right.ref,
            rightTitle: right.title,
            leftPattern,
            rightPattern,
            reason,
          });
        }
      }
    }
  }

  return conflicts;
}
