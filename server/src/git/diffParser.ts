import fs from "node:fs";
import path from "node:path";

export const MAX_FILE_DIFF_BYTES = 64 * 1024;
export const MAX_TOTAL_DIFF_BYTES = 256 * 1024;

export type GitDiffScope = "unstaged" | "staged" | "branch";

export interface GitChangedFile {
  path: string;
  status: string;
  origPath?: string;
}

export interface GitStatusResult {
  isGitRepo: boolean;
  repoRoot: string | null;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: GitChangedFile[];
  unstaged: GitChangedFile[];
  untracked: GitChangedFile[];
  totalChanged: number;
}

export interface GitFileDiff {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  binary: boolean;
  truncated: boolean;
  diff: string;
}

export interface GitDiffResult {
  isGitRepo: boolean;
  scope: GitDiffScope;
  baseRef: string | null;
  files: GitFileDiff[];
  totalAdditions: number;
  totalDeletions: number;
  truncated: boolean;
}

export interface GitCommitSuggestion {
  message: string;
  type: string;
  scope: string | null;
  summary: string;
  basedOn: "staged" | "working-tree";
  filesCount: number;
}

export function isWithinDir(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return (
    rel.length > 0 &&
    !rel.startsWith(`..${path.sep}`) &&
    rel !== ".." &&
    !path.isAbsolute(rel)
  );
}

export function parsePorcelainV2Status(stdout: string, repoRoot: string): GitStatusResult {
  let branch: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const staged: GitChangedFile[] = [];
  const unstaged: GitChangedFile[] = [];
  const untracked: GitChangedFile[] = [];
  const uniquePaths = new Set<string>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    if (rawLine.startsWith("# branch.head ")) {
      branch = rawLine.slice("# branch.head ".length).trim() || null;
      continue;
    }
    if (rawLine.startsWith("# branch.upstream ")) {
      upstream = rawLine.slice("# branch.upstream ".length).trim() || null;
      continue;
    }
    if (rawLine.startsWith("# branch.ab ")) {
      const match = /\+(\d+)\s+-(\d+)/.exec(rawLine);
      if (match) {
        ahead = Number.parseInt(match[1]!, 10) || 0;
        behind = Number.parseInt(match[2]!, 10) || 0;
      }
      continue;
    }
    if (rawLine.startsWith("? ")) {
      const filePath = rawLine.slice(2);
      if (filePath) {
        untracked.push({ path: filePath, status: "?" });
        uniquePaths.add(filePath);
      }
      continue;
    }
    if (rawLine.startsWith("1 ")) {
      const match = /^1\s+(.)(.)\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(.+)$/.exec(rawLine);
      if (!match) continue;
      const [, x, y, filePath] = match;
      if (x && x !== ".") staged.push({ path: filePath!, status: x });
      if (y && y !== ".") unstaged.push({ path: filePath!, status: y });
      uniquePaths.add(filePath!);
      continue;
    }
    if (rawLine.startsWith("2 ")) {
      const match = /^2\s+(.)(.)\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(.+)$/.exec(rawLine);
      if (!match) continue;
      const [, x, y, rest] = match;
      const [filePath, origPath] = rest!.split("\t");
      if (!filePath) continue;
      if (x && x !== ".") staged.push({ path: filePath, status: x, origPath });
      if (y && y !== ".") unstaged.push({ path: filePath, status: y, origPath });
      uniquePaths.add(filePath);
      continue;
    }
    if (rawLine.startsWith("u ")) {
      const match = /^u\s+(.)(.)\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(.+)$/.exec(rawLine);
      if (!match) continue;
      const filePath = match[3];
      if (filePath) {
        unstaged.push({ path: filePath, status: "U" });
        uniquePaths.add(filePath);
      }
    }
  }

  return {
    isGitRepo: true,
    repoRoot,
    branch,
    upstream,
    ahead,
    behind,
    staged,
    unstaged,
    untracked,
    totalChanged: uniquePaths.size,
  };
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return { text, truncated: false };
  const slice = buf.subarray(0, maxBytes).toString("utf8").replace(/\uFFFD$/, "");
  return { text: slice, truncated: true };
}

export function parseUnifiedDiff(rawDiff: string): {
  files: GitFileDiff[];
  totalAdditions: number;
  totalDeletions: number;
  truncated: boolean;
} {
  if (!rawDiff.trim()) {
    return { files: [], totalAdditions: 0, totalDeletions: 0, truncated: false };
  }
  const chunks = rawDiff.split(/(?=^diff --git )/m).filter((chunk) => chunk.trim().length > 0);
  const files: GitFileDiff[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  let totalBytes = 0;
  let anyTruncated = false;

  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/);
    const header = lines[0] ?? "";
    const pathMatch = /^diff --git a\/(.+?) b\/(.+)$/.exec(header);
    const filePath = pathMatch?.[2] ?? pathMatch?.[1] ?? "unknown";
    let status = "M";
    let binary = false;
    let additions = 0;
    let deletions = 0;

    for (const line of lines) {
      if (line.startsWith("new file mode ")) status = "A";
      else if (line.startsWith("deleted file mode ")) status = "D";
      else if (line.startsWith("rename to ")) status = "R";
      else if (line.startsWith("Binary files ") || line === "GIT binary patch") binary = true;
      else if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
      else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
    }

    totalAdditions += additions;
    totalDeletions += deletions;

    const remaining = Math.max(0, MAX_TOTAL_DIFF_BYTES - totalBytes);
    const fileLimit = Math.min(MAX_FILE_DIFF_BYTES, remaining);
    const capped = fileLimit > 0 ? truncateUtf8(chunk.trimEnd(), fileLimit) : { text: "", truncated: true };
    if (capped.truncated) anyTruncated = true;
    totalBytes += Buffer.byteLength(capped.text, "utf8");

    files.push({
      path: filePath,
      status,
      additions,
      deletions,
      binary,
      truncated: capped.truncated,
      diff: binary ? `${header}\nBinary file changed` : capped.text,
    });
  }

  return { files, totalAdditions, totalDeletions, truncated: anyTruncated };
}

export function buildUntrackedFileDiff(
  repoRoot: string,
  relPath: string,
  remainingBytes: number,
): { entry: GitFileDiff; bytesUsed: number } {
  const emptyEntry = (truncated: boolean): { entry: GitFileDiff; bytesUsed: number } => ({
    entry: { path: relPath, status: "?", additions: 0, deletions: 0, binary: false, truncated, diff: "" },
    bytesUsed: 0,
  });
  const fullPath = path.resolve(repoRoot, relPath);
  if (!isWithinDir(repoRoot, fullPath)) return emptyEntry(true);
  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) return emptyEntry(false);
    const readBudget = Math.min(MAX_FILE_DIFF_BYTES, Math.max(0, remainingBytes));
    const readSize = Math.min(stat.size, Math.max(readBudget, 4096));
    const fd = fs.openSync(fullPath, "r");
    const buffer = Buffer.alloc(readSize);
    try {
      fs.readSync(fd, buffer, 0, readSize, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (buffer.includes(0)) {
      const header = `diff --git a/${relPath} b/${relPath}\nnew file\nBinary file`;
      return {
        entry: { path: relPath, status: "?", additions: 0, deletions: 0, binary: true, truncated: false, diff: header },
        bytesUsed: Buffer.byteLength(header, "utf8"),
      };
    }
    const rawContent = buffer.toString("utf8");
    const contentLines = rawContent.length === 0 ? [] : rawContent.replace(/\r\n/g, "\n").split("\n");
    const body = contentLines.map((line) => `+${line}`).join("\n");
    const fullDiff = `diff --git a/${relPath} b/${relPath}\nnew file\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${contentLines.length} @@\n${body}`;
    const capped = readBudget > 0 ? truncateUtf8(fullDiff, readBudget) : { text: "", truncated: true };
    return {
      entry: {
        path: relPath,
        status: "?",
        additions: contentLines.length,
        deletions: 0,
        binary: false,
        truncated: capped.truncated || stat.size > readSize,
        diff: capped.text,
      },
      bytesUsed: Buffer.byteLength(capped.text, "utf8"),
    };
  } catch {
    return emptyEntry(false);
  }
}

function inferCommitType(files: GitChangedFile[], diffText: string): string {
  const paths = files.map((f) => f.path.toLowerCase());
  if (paths.length > 0 && paths.every((p) => p.endsWith(".md") || p.startsWith("docs/"))) return "docs";
  if (paths.length > 0 && paths.every((p) => /(?:^|\/)(?:test|tests|__tests__)\/|\.test\.|\.spec\./.test(p))) return "test";
  if (paths.length > 0 && paths.every((p) => p.endsWith(".css") || p.endsWith(".scss"))) return "style";
  if (paths.length > 0 && paths.every((p) => /(?:^|\/)(?:package(?:-lock)?\.json|tsconfig.*\.json|\.github\/|scripts\/)/.test(p))) return "chore";
  const hasNewFiles = files.some((f) => f.status === "A" || f.status === "?");
  const mentionsFix = /\b(fix|bug|error|guard|prevent|fallback|hotfix)\b/i.test(diffText);
  if (!hasNewFiles && mentionsFix) return "fix";
  if (hasNewFiles) return "feat";
  if (files.every((f) => f.status === "D")) return "chore";
  return "refactor";
}

function inferCommitScope(files: GitChangedFile[]): string | null {
  const roots = new Set<string>();
  for (const file of files) {
    const parts = file.path.replace(/\\/g, "/").split("/").filter(Boolean);
    if (parts.length > 1) roots.add(parts[0]!.toLowerCase());
  }
  if (roots.size === 1) {
    const single = [...roots][0]!;
    if (/^[a-z0-9_-]{1,24}$/.test(single)) return single;
  }
  return null;
}

export function buildCommitSuggestion(
  files: GitChangedFile[],
  diffSample: string,
  basedOn: "staged" | "working-tree",
): GitCommitSuggestion {
  if (files.length === 0) {
    return {
      message: "chore: update workspace",
      type: "chore",
      scope: null,
      summary: "update workspace",
      basedOn,
      filesCount: 0,
    };
  }
  const type = inferCommitType(files, diffSample);
  const scope = inferCommitScope(files);
  const primaryName = path.posix.basename(files[0]!.path.replace(/\\/g, "/"));
  const verb = files.every((f) => f.status === "A" || f.status === "?")
    ? "add"
    : files.every((f) => f.status === "D")
      ? "remove"
      : type === "fix"
        ? "fix"
        : "update";
  const rest = files.length - 1;
  const subject =
    rest === 0
      ? `${verb} ${primaryName}`
      : `${verb} ${primaryName} and ${rest} other ${rest === 1 ? "file" : "files"}`;
  const prefix = scope ? `${type}(${scope}): ` : `${type}: `;
  const summary = subject.slice(0, Math.max(12, 72 - prefix.length));
  return {
    message: `${prefix}${summary}`,
    type,
    scope,
    summary,
    basedOn,
    filesCount: files.length,
  };
}
