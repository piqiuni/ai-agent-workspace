import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  buildTurnCheckpointKey,
  CHECKPOINT_REF_PREFIX,
  CheckpointError,
  checkpointLabelFromText,
  checkpointRefPath,
  cleanupTempIndex,
  countTreeDiffFiles,
  DEFAULT_MAX_DIFF_BYTES,
  EMPTY_TREE_OID,
  isStrictSubpath,
  listTreeFiles,
  makeTempIndexPath,
  parseDiffFiles,
  parseStoredCheckpointMeta,
  pruneEmptyParents,
  resolveGitRepoRoot,
  resolveOptionalOid,
  runGit,
  runGitWithStdin,
  sanitizeRefSegment,
  validateTurnKeyParam,
  writeWorkingTreeSnapshot,
  type CheckpointDiffFile,
  type CheckpointKind,
  type StoredCheckpointMeta,
  type TurnCheckpointSummary,
} from "./checkpointPlumbing.js";

export {
  buildTurnCheckpointKey,
  CHECKPOINT_REF_PREFIX,
  CheckpointError,
  checkpointLabelFromText,
  checkpointRefPath,
  DEFAULT_MAX_DIFF_BYTES,
  resolveGitRepoRoot,
  sanitizeRefSegment,
  validateTurnKeyParam,
  type CheckpointDiffFile,
  type CheckpointKind,
  type TurnCheckpointSummary,
};

export interface CaptureTurnCheckpointOptions {
  cwd: string;
  sessionId: string;
  turnKey?: string;
  label?: string | null;
  kind?: CheckpointKind;
  force?: boolean;
}

export interface CaptureTurnCheckpointResult {
  captured: boolean;
  skipped: boolean;
  reason?: "not_git_repo" | "no_changes" | "invalid_input";
  repoRoot: string | null;
  checkpoint: TurnCheckpointSummary | null;
}

export interface ListTurnCheckpointsResult {
  isGitRepo: boolean;
  repoRoot: string | null;
  checkpoints: TurnCheckpointSummary[];
}

export interface CheckpointDiffResult {
  turnKey: string;
  ref: string;
  commitOid: string;
  compareTo: string;
  files: CheckpointDiffFile[];
  diff: string;
  truncated: boolean;
  totalBytes: number;
  stats: { filesChanged: number; insertions: number; deletions: number };
}

export interface RestoreTurnCheckpointResult {
  ok: true;
  restoredRef: string;
  restoredTurnKey: string;
  backupRef: string;
  backupTurnKey: string;
  restoredFilesCount: number;
}

export async function listTurnCheckpoints(
  cwd: string,
  sessionId: string,
): Promise<ListTurnCheckpointsResult> {
  const repoRoot = await resolveGitRepoRoot(cwd);
  if (!repoRoot) return { isGitRepo: false, repoRoot: null, checkpoints: [] };
  const safeSession = sanitizeRefSegment(sessionId, "session");
  const prefix = `${CHECKPOINT_REF_PREFIX}/${safeSession}`;
  const { stdout } = await runGit(repoRoot, [
    "for-each-ref",
    "--sort=-committerdate",
    "--format=%(refname)%1f%(objectname)%1f%(committerdate:unix)%1f%(contents)%1e",
    prefix,
  ]);
  const checkpoints: TurnCheckpointSummary[] = [];
  for (const record of stdout.split("\x1e")) {
    const trimmed = record.replace(/^\r?\n/, "");
    if (!trimmed) continue;
    const parts = trimmed.split("\x1f");
    if (parts.length < 4) continue;
    const ref = parts[0]!.trim();
    const commitOid = parts[1]!.trim();
    const committerSec = Number.parseInt(parts[2]!.trim(), 10);
    const body = parts.slice(3).join("\x1f");
    if (!ref || !commitOid || !ref.startsWith(`${prefix}/`)) continue;
    checkpoints.push(parseStoredCheckpointMeta(body, ref, commitOid, committerSec));
  }
  checkpoints.sort((a, b) => b.createdAt - a.createdAt);
  return { isGitRepo: true, repoRoot, checkpoints };
}

export async function captureTurnCheckpoint(
  options: CaptureTurnCheckpointOptions,
): Promise<CaptureTurnCheckpointResult> {
  const sessionId = String(options.sessionId ?? "").trim();
  if (!sessionId || !String(options.cwd ?? "").trim()) {
    return { captured: false, skipped: true, reason: "invalid_input", repoRoot: null, checkpoint: null };
  }
  const repoRoot = await resolveGitRepoRoot(options.cwd);
  if (!repoRoot) {
    return { captured: false, skipped: true, reason: "not_git_repo", repoRoot: null, checkpoint: null };
  }

  const headOid = await resolveOptionalOid(repoRoot, "HEAD");
  const existing = await listTurnCheckpoints(repoRoot, sessionId);
  const latest = existing.checkpoints[0] ?? null;
  const treeOid = await writeWorkingTreeSnapshot(repoRoot, headOid);

  let baseTreeOid = headOid
    ? (await resolveOptionalOid(repoRoot, `${headOid}^{tree}`)) ?? EMPTY_TREE_OID
    : EMPTY_TREE_OID;
  if (latest) {
    const latestTreeOid = await resolveOptionalOid(repoRoot, `${latest.commitOid}^{tree}`);
    if (latestTreeOid) {
      if (!options.force && latestTreeOid === treeOid) {
        return { captured: false, skipped: true, reason: "no_changes", repoRoot, checkpoint: null };
      }
      baseTreeOid = latestTreeOid;
    }
  }

  const changedFiles = await countTreeDiffFiles(repoRoot, baseTreeOid, treeOid);
  const createdAt = Date.now();
  const kind: CheckpointKind = options.kind ?? "turn";
  const turnKey = options.turnKey
    ? sanitizeRefSegment(options.turnKey, kind === "pre-restore" ? "pre-restore" : "turn")
    : buildTurnCheckpointKey(kind === "pre-restore" ? "pre-restore" : "turn");
  const label = checkpointLabelFromText(options.label ?? "");
  const ref = checkpointRefPath(sessionId, turnKey);

  const meta: StoredCheckpointMeta = {
    v: 1,
    sessionId,
    turnKey,
    label,
    kind,
    createdAt,
    filesChanged: changedFiles.length,
  };
  const header = label ? `[sovrel-checkpoint] ${turnKey}: ${label}` : `[sovrel-checkpoint] ${turnKey}`;
  const commitArgs = ["commit-tree", treeOid];
  const parentOid = latest?.commitOid ?? headOid;
  if (parentOid) commitArgs.push("-p", parentOid);
  const gitTimestamp = `${Math.floor(createdAt / 1000)} +0000`;
  const commitOid = (
    await runGitWithStdin(repoRoot, commitArgs, `${header}\n\n${JSON.stringify(meta)}\n`, {
      GIT_AUTHOR_NAME: "Sovrel Checkpoint",
      GIT_AUTHOR_EMAIL: "checkpoint@sovrel.local",
      GIT_COMMITTER_NAME: "Sovrel Checkpoint",
      GIT_COMMITTER_EMAIL: "checkpoint@sovrel.local",
      GIT_AUTHOR_DATE: gitTimestamp,
      GIT_COMMITTER_DATE: gitTimestamp,
    })
  ).trim();
  if (!commitOid) throw new Error("git commit-tree returned empty OID");

  await runGit(repoRoot, ["update-ref", ref, commitOid]);
  return {
    captured: true,
    skipped: false,
    repoRoot,
    checkpoint: { turnKey, ref, commitOid, createdAt, label, kind, filesChanged: changedFiles.length },
  };
}

export function captureTurnCheckpointSafe(options: {
  cwd: string | null | undefined;
  sessionId: string;
  turnKey?: string;
  label?: string | null;
}): void {
  const cwd = String(options.cwd ?? "").trim();
  if (!cwd) return;
  void captureTurnCheckpoint({
    cwd,
    sessionId: options.sessionId,
    turnKey: options.turnKey,
    label: options.label,
  }).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[checkpoints] capture skipped for ${options.sessionId}: ${message}\n`);
  });
}

export async function diffFromCheckpoint(
  cwd: string,
  sessionId: string,
  turnKey: string,
  options: { compareTurnKey?: string | null; maxDiffBytes?: number } = {},
): Promise<CheckpointDiffResult> {
  const repoRoot = await resolveGitRepoRoot(cwd);
  if (!repoRoot) throw new CheckpointError(400, "not_git_repo", "Directory is not a Git repository");
  const safeTurnKey = validateTurnKeyParam(turnKey);
  const ref = checkpointRefPath(sessionId, safeTurnKey);
  const commitOid = await resolveOptionalOid(repoRoot, ref);
  if (!commitOid) throw new CheckpointError(404, "not_found", `Checkpoint '${safeTurnKey}' not found`);
  const fromTreeOid = (await resolveOptionalOid(repoRoot, `${commitOid}^{tree}`)) ?? EMPTY_TREE_OID;

  let toTreeOid: string;
  let compareTo = "working-tree";
  if (options.compareTurnKey && options.compareTurnKey.trim()) {
    const safeCompare = validateTurnKeyParam(options.compareTurnKey);
    const compareOid = await resolveOptionalOid(repoRoot, checkpointRefPath(sessionId, safeCompare));
    if (!compareOid) {
      throw new CheckpointError(404, "not_found", `Comparison checkpoint '${safeCompare}' not found`);
    }
    toTreeOid = (await resolveOptionalOid(repoRoot, `${compareOid}^{tree}`)) ?? EMPTY_TREE_OID;
    compareTo = safeCompare;
  } else {
    toTreeOid = await writeWorkingTreeSnapshot(repoRoot, await resolveOptionalOid(repoRoot, "HEAD"));
  }

  const [nameStatusRes, numstatRes, unifiedRes] = await Promise.all([
    runGit(repoRoot, ["diff", "--name-status", fromTreeOid, toTreeOid]),
    runGit(repoRoot, ["diff", "--numstat", fromTreeOid, toTreeOid]),
    runGit(repoRoot, ["diff", "--unified=3", fromTreeOid, toTreeOid]),
  ]);

  const files = parseDiffFiles(nameStatusRes.stdout, numstatRes.stdout);
  const insertions = files.reduce((sum, item) => sum + item.additions, 0);
  const deletions = files.reduce((sum, item) => sum + item.deletions, 0);
  const maxBytes = Math.max(1024, options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES);
  const rawDiff = unifiedRes.stdout;
  const totalBytes = Buffer.byteLength(rawDiff, "utf8");
  let diff = rawDiff;
  let truncated = false;
  if (totalBytes > maxBytes) {
    truncated = true;
    const sliced = Buffer.from(rawDiff, "utf8").subarray(0, maxBytes).toString("utf8");
    const lastNewline = sliced.lastIndexOf("\n");
    diff = lastNewline > 0 ? sliced.slice(0, lastNewline) : sliced;
  }

  return {
    turnKey: safeTurnKey,
    ref,
    commitOid,
    compareTo,
    files,
    diff,
    truncated,
    totalBytes,
    stats: { filesChanged: files.length, insertions, deletions },
  };
}

export async function restoreTurnCheckpoint(
  cwd: string,
  sessionId: string,
  turnKey: string,
  options: { confirm?: boolean },
): Promise<RestoreTurnCheckpointResult> {
  if (options?.confirm !== true) {
    throw new CheckpointError(
      400,
      "validation_failed",
      "Explicit confirmation (confirm: true) is required to restore a checkpoint",
    );
  }
  const repoRoot = await resolveGitRepoRoot(cwd);
  if (!repoRoot) throw new CheckpointError(400, "not_git_repo", "Directory is not a Git repository");
  const safeTurnKey = validateTurnKeyParam(turnKey);
  const targetRef = checkpointRefPath(sessionId, safeTurnKey);
  const targetCommitOid = await resolveOptionalOid(repoRoot, targetRef);
  if (!targetCommitOid) throw new CheckpointError(404, "not_found", `Checkpoint '${safeTurnKey}' not found`);
  const targetTreeOid = (await resolveOptionalOid(repoRoot, `${targetCommitOid}^{tree}`)) ?? EMPTY_TREE_OID;

  // Always capture a pre-restore safety snapshot before modifying working tree files.
  const backupTurnKey = `pre-restore-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`;
  const backup = await captureTurnCheckpoint({
    cwd: repoRoot,
    sessionId,
    turnKey: backupTurnKey,
    label: `Auto backup before restoring ${safeTurnKey}`,
    kind: "pre-restore",
    force: true,
  });
  if (!backup.captured || !backup.checkpoint) {
    throw new CheckpointError(500, "backup_failed", "Could not capture pre-restore safety snapshot");
  }

  const backupTreeOid =
    (await resolveOptionalOid(repoRoot, `${backup.checkpoint.commitOid}^{tree}`)) ?? EMPTY_TREE_OID;
  const [changedFiles, backupFiles, targetFiles] = await Promise.all([
    countTreeDiffFiles(repoRoot, backupTreeOid, targetTreeOid),
    listTreeFiles(repoRoot, backupTreeOid),
    listTreeFiles(repoRoot, targetTreeOid),
  ]);

  const targetSet = new Set(targetFiles);
  for (const relPath of backupFiles) {
    if (targetSet.has(relPath)) continue;
    const absPath = path.resolve(repoRoot, relPath);
    if (!isStrictSubpath(repoRoot, absPath) || relPath.split(/[\\/]/)[0] === ".git") continue;
    try {
      fs.rmSync(absPath, { force: true, recursive: true });
      pruneEmptyParents(repoRoot, path.dirname(absPath));
    } catch { /* continue removing extra files */ }
  }

  const tmpIndex = makeTempIndexPath();
  const gitEnv = { GIT_INDEX_FILE: tmpIndex };
  try {
    await runGit(repoRoot, ["read-tree", targetTreeOid], gitEnv);
    if (targetFiles.length > 0) await runGit(repoRoot, ["checkout-index", "-a", "-f"], gitEnv);
  } finally {
    cleanupTempIndex(tmpIndex);
  }

  return {
    ok: true,
    restoredRef: targetRef,
    restoredTurnKey: safeTurnKey,
    backupRef: backup.checkpoint.ref,
    backupTurnKey: backup.checkpoint.turnKey,
    restoredFilesCount: changedFiles.length,
  };
}
