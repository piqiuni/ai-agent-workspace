import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertFencedPath, atomicWriteFile, McpSkillsError, readBoundedFile } from "../mcpSkills/fsFence.js";
import { validateGitHubRepo } from "./githubGhAdapter.js";

export interface PromotionIntent {
  version: 1;
  projectId: string;
  sourceRef: string;
  sourcePath?: string;
  repository: string;
  operationId: string;
  state: "sending" | "remote_created" | "mapped" | "outcome_unknown";
  createdAt: number;
  issueRef: string | null;
  issueUrl: string | null;
  projectNumber?: number;
  projectOutcome?: "pending" | "added" | "outcome_unknown";
}
function validIntent(value: unknown): value is PromotionIntent {
  if (!value || typeof value !== "object") return false;
  const item = value as PromotionIntent;
  if (item.version !== 1 || typeof item.projectId !== "string" || !item.projectId
    || typeof item.sourceRef !== "string" || !item.sourceRef || typeof item.repository !== "string"
    || typeof item.operationId !== "string" || !item.operationId || !Number.isFinite(item.createdAt)
    || !["sending", "remote_created", "mapped", "outcome_unknown"].includes(item.state)) return false;
  try { validateGitHubRepo(item.repository); } catch { return false; }
  if (item.sourcePath !== undefined && (typeof item.sourcePath !== "string" || !item.sourcePath)) return false;
  if (item.projectOutcome !== undefined && (!["pending", "added", "outcome_unknown"].includes(item.projectOutcome)
    || !Number.isSafeInteger(item.projectNumber) || item.projectNumber! < 1)) return false;
  if (item.issueRef === null && item.issueUrl === null) return !["remote_created", "mapped"].includes(item.state);
  return typeof item.issueRef === "string" && /^#[1-9]\d*$/.test(item.issueRef)
    && typeof item.issueUrl === "string"
    && item.issueUrl.toLowerCase() === `https://github.com/${item.repository}/issues/${item.issueRef.slice(1)}`.toLowerCase();
}
export function canonicalPromotionSource(root: string, sourcePath: string): string {
  const realRoot = fs.realpathSync(root);
  const absolute = path.resolve(realRoot, sourcePath);
  assertFencedPath(realRoot, absolute);
  const realFile = fs.realpathSync(absolute);
  assertFencedPath(realRoot, realFile);
  const relative = path.relative(realRoot, realFile).replace(/\\/g, "/");
  return process.platform === "win32" ? relative.toLowerCase() : relative;
}
function physicalLock(root: string, sourcePath: string, sourceRef: string): string {
  const key = crypto.createHash("sha256").update(JSON.stringify([sourcePath, sourceRef])).digest("hex");
  const file = path.resolve(fs.realpathSync(root), ".sovrel", "promotion-sources", `${key}.json`);
  assertFencedPath(root, file);
  return file;
}
export function assertPromotionSource(root: string, intent: PromotionIntent, actualSourcePath: string): void {
  const source = canonicalPromotionSource(root, actualSourcePath);
  if (!intent.sourcePath || intent.sourcePath !== source) {
    throw new McpSkillsError("Promotion source requires manual reconciliation", 409, "promotion_source_changed");
  }
  const file = physicalLock(root, source, intent.sourceRef);
  const read = readBoundedFile(file, 16_384);
  let lock: PromotionIntent | null = null;
  try { lock = JSON.parse(read?.content ?? "null") as PromotionIntent | null; } catch { /* Fail closed. */ }
  if (!validIntent(lock) || lock.operationId !== intent.operationId || lock.projectId !== intent.projectId
    || lock.sourcePath !== source || lock.repository.toLowerCase() !== intent.repository.toLowerCase()) {
    throw new McpSkillsError("Promotion physical claim changed", 409, "operation_outcome_unknown");
  }
}
function location(root: string, projectId: string, sourceRef: string, repository: string): string {
  const key = crypto.createHash("sha256").update(JSON.stringify([projectId, sourceRef, repository.toLowerCase()])).digest("hex");
  const file = path.resolve(root, ".sovrel", "promotion-intents", `${key}.json`);
  assertFencedPath(root, file);
  return file;
}
export function readPromotionIntent(root: string, projectId: string, sourceRef: string, repository: string): PromotionIntent | null {
  const file = location(root, projectId, sourceRef, repository);
  const read = readBoundedFile(file, 16_384);
  if (!read) return null;
  let value: unknown;
  try { value = JSON.parse(read.content); } catch { /* Invalid journals stay fenced. */ }
  if (!validIntent(value) || value.projectId !== projectId || value.sourceRef !== sourceRef
    || value.repository.toLowerCase() !== repository.toLowerCase()
    || !["sending", "remote_created", "mapped", "outcome_unknown"].includes(value.state)) {
    throw new McpSkillsError("Invalid promotion intent", 409, "operation_outcome_unknown");
  }
  return value;
}
/** Existing histories fence a changed target; reads never initialize metadata. */
export function assertPromotionTarget(root: string, projectId: string, sourceRef: string, repository: string, sourcePath?: string): void {
  const source = sourcePath ? canonicalPromotionSource(root, sourcePath) : undefined;
  if (source) {
    const lockFile = physicalLock(root, source, sourceRef);
    if (readBoundedFile(lockFile, 16_384)) {
      const own = readPromotionIntent(root, projectId, sourceRef, repository);
      if (!own || own.sourcePath !== source) {
        throw new McpSkillsError("Physical source is already claimed; manual reconciliation required", 409, "promotion_source_changed");
      }
      assertPromotionSource(root, own, sourcePath!);
    }
  }
  const directory = path.resolve(root, ".sovrel", "promotion-intents");
  assertFencedPath(root, directory);
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory)) {
    if (!/^[a-f0-9]{64}\.json$/.test(entry)) continue;
    const file = path.join(directory, entry);
    assertFencedPath(root, file);
    const read = readBoundedFile(file, 16_384);
    let value: unknown;
    try { value = JSON.parse(read?.content ?? "null"); } catch { /* Fail closed below. */ }
    if (!validIntent(value)) throw new McpSkillsError("Invalid promotion history", 409, "operation_outcome_unknown");
    if (value.sourceRef === sourceRef && (!value.sourcePath || !source || value.sourcePath === source)
      && value.projectId !== projectId) {
      throw new McpSkillsError("Physical source already has promotion history in another project namespace", 409, "promotion_source_changed");
    }
    if (value.projectId === projectId && value.sourceRef === sourceRef
      && value.repository.toLowerCase() !== repository.toLowerCase()) {
      throw new McpSkillsError("Promotion target changed; review existing repository history", 409, "promotion_target_changed");
    }
  }
}
export function claimPromotionIntent(root: string, projectId: string, sourceRef: string, repository: string, sourcePath?: string): PromotionIntent {
  const repo = validateGitHubRepo(repository);
  assertPromotionTarget(root, projectId, sourceRef, repo, sourcePath);
  const file = location(root, projectId, sourceRef, repo);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  assertFencedPath(root, file);
  const intent: PromotionIntent = { version: 1, projectId, sourceRef, repository: repo,
    sourcePath: sourcePath ? canonicalPromotionSource(root, sourcePath) : undefined,
    operationId: crypto.randomUUID(), state: "sending", createdAt: Date.now(), issueRef: null, issueUrl: null };
  if (intent.sourcePath) {
    const lock = physicalLock(root, intent.sourcePath, sourceRef);
    fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
    assertFencedPath(root, lock);
    const lockFd = fs.openSync(lock, "wx", 0o600);
    try {
      assertFencedPath(root, lock);
      fs.writeFileSync(lockFd, JSON.stringify(intent)); fs.fsyncSync(lockFd);
    } finally { fs.closeSync(lockFd); }
    assertPromotionSource(root, intent, sourcePath!);
  }
  let fd: number;
  try { fd = fs.openSync(file, "wx", 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new McpSkillsError("Prior promotion requires reconciliation", 409, "operation_outcome_unknown");
    }
    throw error;
  }
  try {
    assertFencedPath(root, file);
    const opened = fs.fstatSync(fd);
    const named = fs.lstatSync(file);
    if (opened.ino !== named.ino || opened.dev !== named.dev) throw new McpSkillsError("Intent path changed", 409);
    fs.writeFileSync(fd, JSON.stringify(intent)); fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  return intent;
}
export function recordPromotionIntent(root: string, intent: PromotionIntent): void {
  const file = location(root, intent.projectId, intent.sourceRef, intent.repository);
  const previous = readPromotionIntent(root, intent.projectId, intent.sourceRef, intent.repository);
  const transitions: Record<PromotionIntent["state"], readonly PromotionIntent["state"][]> = {
    sending: ["sending", "remote_created", "outcome_unknown"],
    remote_created: ["remote_created", "mapped"],
    mapped: ["mapped"],
    outcome_unknown: ["outcome_unknown"],
  };
  if (!validIntent(intent) || !previous || previous.operationId !== intent.operationId
    || previous.sourcePath !== intent.sourcePath
    || previous.createdAt !== intent.createdAt || !transitions[previous.state].includes(intent.state)
    || (previous.projectNumber !== undefined && previous.projectNumber !== intent.projectNumber)
    || (previous.projectOutcome === "pending" && intent.projectOutcome === undefined)
    || (previous.projectOutcome === "added" && intent.projectOutcome !== "added")
    || (previous.projectOutcome === "outcome_unknown" && intent.projectOutcome !== "outcome_unknown")
    || (previous.issueRef !== null && (previous.issueRef !== intent.issueRef || previous.issueUrl !== intent.issueUrl))) {
    throw new McpSkillsError("Promotion intent changed", 409, "operation_outcome_unknown");
  }
  assertFencedPath(root, file);
  atomicWriteFile(file, JSON.stringify(intent));
}
