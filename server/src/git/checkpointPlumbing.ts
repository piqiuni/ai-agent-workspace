import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { buildSafeGitArgs } from "./safeGitArgs.js";

const execFileAsync = promisify(execFile);

export const CHECKPOINT_REF_PREFIX = "refs/sovrel/checkpoints";
export const EMPTY_TREE_OID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
export const DEFAULT_MAX_DIFF_BYTES = 256 * 1024;
const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

export type CheckpointKind = "turn" | "pre-restore";

export class CheckpointError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CheckpointError";
  }
}

export interface TurnCheckpointSummary {
  turnKey: string;
  ref: string;
  commitOid: string;
  createdAt: number;
  label: string;
  kind: CheckpointKind;
  filesChanged: number;
}

export interface CheckpointDiffFile {
  path: string;
  status: string;
  additions: number;
  deletions: number;
}

export interface StoredCheckpointMeta {
  v: 1;
  sessionId: string;
  turnKey: string;
  label: string;
  kind: CheckpointKind;
  createdAt: number;
  filesChanged: number;
}

export function sanitizeRefSegment(raw: string, fallbackPrefix = "item"): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return `${fallbackPrefix}-${crypto.randomBytes(4).toString("hex")}`;
  if (SAFE_SEGMENT_RE.test(trimmed) && !trimmed.includes("..")) return trimmed;
  const hash = crypto.createHash("sha256").update(trimmed).digest("hex").slice(0, 10);
  const cleaned = trimmed
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "")
    .slice(0, 48);
  return cleaned ? `${cleaned}-${hash}` : `${fallbackPrefix}-${hash}`;
}

export function validateTurnKeyParam(raw: string): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed || trimmed.length > 120 || !SAFE_SEGMENT_RE.test(trimmed) || trimmed.includes("..")) {
    throw new CheckpointError(400, "validation_failed", "Invalid checkpoint turnKey");
  }
  return trimmed;
}

export function buildTurnCheckpointKey(prefix = "turn"): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return `${prefix}-${stamp}-${crypto.randomBytes(3).toString("hex")}`;
}

export function checkpointLabelFromText(text: unknown, maxLen = 72): string {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

export function checkpointRefPath(sessionId: string, turnKey: string): string {
  return `${CHECKPOINT_REF_PREFIX}/${sanitizeRefSegment(sessionId, "session")}/${sanitizeRefSegment(turnKey, "turn")}`;
}

export async function runGit(
  cwd: string,
  args: string[],
  envExtra: Record<string, string | undefined> = {},
): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync(
    "git",
    buildSafeGitArgs([
      "-c",
      "core.quotepath=false",
      "-c",
      "core.autocrlf=false",
      "-c",
      "core.safecrlf=false",
      ...args,
    ]),
    {
      cwd,
      env: { ...process.env, ...envExtra },
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      encoding: "utf8",
    },
  );
  return {
    stdout: typeof result.stdout === "string" ? result.stdout : String(result.stdout ?? ""),
    stderr: typeof result.stderr === "string" ? result.stderr : String(result.stderr ?? ""),
  };
}

export function runGitWithStdin(
  cwd: string,
  args: string[],
  stdinText: string,
  envExtra: Record<string, string | undefined> = {},
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn("git", buildSafeGitArgs(["-c", "core.quotepath=false", ...args]), {
      cwd,
      env: { ...process.env, ...envExtra },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error(`git ${args[0] ?? ""} timed out after ${GIT_TIMEOUT_MS}ms`));
    }, GIT_TIMEOUT_MS);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr.trim() || `git ${args[0] ?? ""} exited with code ${code}`));
    });
    child.stdin.end(stdinText, "utf8");
  });
}

export async function resolveGitRepoRoot(cwd: string | null | undefined): Promise<string | null> {
  const candidate = String(cwd ?? "").trim();
  if (!candidate) return null;
  let stat: fs.Stats;
  try { stat = fs.statSync(candidate); } catch { return null; }
  const dir = stat.isDirectory() ? candidate : path.dirname(candidate);
  try {
    const { stdout } = await runGit(dir, ["rev-parse", "--show-toplevel"]);
    const root = stdout.trim();
    return root ? path.resolve(root) : null;
  } catch {
    return null;
  }
}

export async function resolveOptionalOid(repoRoot: string, rev: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(repoRoot, ["rev-parse", "--verify", "--quiet", rev]);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export function makeTempIndexPath(): string {
  return path.join(os.tmpdir(), `sovrel-ckpt-idx-${process.pid}-${crypto.randomUUID()}`);
}

export function cleanupTempIndex(tmpIndex: string): void {
  try { fs.rmSync(tmpIndex, { force: true }); } catch { /* ignore */ }
  try { fs.rmSync(`${tmpIndex}.lock`, { force: true }); } catch { /* ignore */ }
}

export async function writeWorkingTreeSnapshot(
  repoRoot: string,
  headOid: string | null,
): Promise<string> {
  const tmpIndex = makeTempIndexPath();
  const gitEnv = { GIT_INDEX_FILE: tmpIndex };
  try {
    if (headOid) await runGit(repoRoot, ["read-tree", headOid], gitEnv);
    await runGit(repoRoot, ["add", "-A"], gitEnv);
    const { stdout } = await runGit(repoRoot, ["write-tree"], gitEnv);
    const treeOid = stdout.trim();
    if (!treeOid) throw new Error("git write-tree returned empty OID");
    return treeOid;
  } finally {
    cleanupTempIndex(tmpIndex);
  }
}

export async function countTreeDiffFiles(
  repoRoot: string,
  fromTreeOid: string,
  toTreeOid: string,
): Promise<string[]> {
  if (fromTreeOid === toTreeOid) return [];
  const { stdout } = await runGit(repoRoot, [
    "diff-tree", "--no-commit-id", "--name-only", "-r", "-z", fromTreeOid, toTreeOid,
  ]);
  return stdout.split("\0").filter(Boolean);
}

export async function listTreeFiles(repoRoot: string, treeOid: string): Promise<string[]> {
  if (treeOid === EMPTY_TREE_OID) return [];
  const { stdout } = await runGit(repoRoot, ["ls-tree", "-r", "--name-only", "-z", treeOid]);
  return stdout.split("\0").filter(Boolean);
}

export function parseStoredCheckpointMeta(
  body: string,
  ref: string,
  commitOid: string,
  committerUnixSec: number,
): TurnCheckpointSummary {
  const fallbackTurnKey = ref.slice(ref.lastIndexOf("/") + 1);
  const fallbackCreatedAt = Number.isFinite(committerUnixSec) ? committerUnixSec * 1000 : Date.now();
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim();
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(line) as Partial<StoredCheckpointMeta>;
      if (parsed && parsed.v === 1) {
        return {
          turnKey: typeof parsed.turnKey === "string" && parsed.turnKey ? parsed.turnKey : fallbackTurnKey,
          ref,
          commitOid,
          createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : fallbackCreatedAt,
          label: typeof parsed.label === "string" ? parsed.label : "",
          kind: parsed.kind === "pre-restore" ? "pre-restore" : "turn",
          filesChanged: typeof parsed.filesChanged === "number" ? parsed.filesChanged : 0,
        };
      }
    } catch { /* fall through */ }
  }
  return {
    turnKey: fallbackTurnKey,
    ref,
    commitOid,
    createdAt: fallbackCreatedAt,
    label: lines[0]?.replace(/^\[sovrel-checkpoint\]\s*/, "").trim() ?? "",
    kind: fallbackTurnKey.startsWith("pre-restore-") ? "pre-restore" : "turn",
    filesChanged: 0,
  };
}

export function parseDiffFiles(nameStatusOut: string, numstatOut: string): CheckpointDiffFile[] {
  const statusMap = new Map<string, string>();
  for (const line of nameStatusOut.replace(/\r\n/g, "\n").split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const status = (parts[0] ?? "M").trim();
    const filePath = (parts[parts.length - 1] ?? "").trim();
    if (filePath) statusMap.set(filePath, status);
  }
  const files: CheckpointDiffFile[] = [];
  const seen = new Set<string>();
  for (const line of numstatOut.replace(/\r\n/g, "\n").split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const additions = parts[0] === "-" ? 0 : Number.parseInt(parts[0]!, 10) || 0;
    const deletions = parts[1] === "-" ? 0 : Number.parseInt(parts[1]!, 10) || 0;
    const filePath = parts.slice(2).join("\t").trim();
    if (!filePath) continue;
    seen.add(filePath);
    files.push({ path: filePath, status: statusMap.get(filePath) ?? "M", additions, deletions });
  }
  for (const [filePath, status] of statusMap.entries()) {
    if (!seen.has(filePath)) files.push({ path: filePath, status, additions: 0, deletions: 0 });
  }
  return files;
}

export function isStrictSubpath(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return Boolean(rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

export function pruneEmptyParents(repoRoot: string, startDir: string): void {
  let current = startDir;
  while (isStrictSubpath(repoRoot, current)) {
    if (path.basename(current) === ".git") break;
    try {
      if (fs.readdirSync(current).length > 0) break;
      fs.rmdirSync(current);
      current = path.dirname(current);
    } catch { break; }
  }
}
