import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { db } from "../../db/core.js";
import { assertFencedPath, atomicWriteFile, McpSkillsError, readBoundedFile } from "../../mcpSkills/fsFence.js";
import { listArtifactAcceptance } from "../artifacts/ledger.js";
import { MAX_DOCUMENT_BYTES } from "../documentIndex.js";
import { getProjectDocumentIndex } from "../documentIndexRegistry.js";
import { getProjectOkr } from "../okr/service.js";
import { createAdapterForContext, resolveProjectPmContext, type PmCouplingDeps } from "../workspaceCoupling.js";
import { renderReviewDraft, reviewDigest } from "./draft.js";
import { resolveReviewPeriod, type ReviewPeriodInput } from "./period.js";
import { summarizeReview } from "./summary.js";

export interface ReviewDraftInput extends ReviewPeriodInput { notes?: string }
interface Pending {
  userId: string;
  projectId: string;
  input: ReviewDraftInput;
  sampledAt: number;
  digest: string;
  expires: number;
}
const pending = new Map<string, Pending>();
const TTL = 10 * 60_000;

function context(userId: string, projectId: string, input: ReviewDraftInput) {
  const ctx = resolveProjectPmContext(userId, projectId);
  if (!ctx.localRoot || !ctx.definition) {
    throw new McpSkillsError("A verified project document source is required", 409, "config_source_ambiguous");
  }
  const period = resolveReviewPeriod(input);
  const zone = reviewDigest(period.timeZone).slice(0, 12);
  const relative = path.posix.normalize(`${ctx.definition.definition.documentPaths.reviews}/${period.startDate}_${period.endDate}_${zone}.md`);
  const absolute = path.resolve(ctx.localRoot, relative);
  assertFencedPath(ctx.localRoot, absolute);
  return { ctx, period, relative, absolute, root: ctx.localRoot };
}

async function candidate(userId: string, projectId: string, input: ReviewDraftInput, sampledAt: number, deps: PmCouplingDeps) {
  const source = context(userId, projectId, input);
  const items = await createAdapterForContext(source.ctx, deps).listItems();
  const okr = getProjectOkr(userId, projectId);
  const hasLedger = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get("pm_artifact_acceptance");
  const acceptance = hasLedger ? listArtifactAcceptance(db, userId, projectId) : [];
  const tracker = source.ctx.config.mode === "markdown" ? "markdown" : `github:${source.ctx.config.githubRepo}`;
  const available = new Set(items.map(item => `sovrel-ref:v1:${JSON.stringify([projectId, "work-item", tracker, item.ref])}`));
  for (const document of okr.documents) {
    for (const kr of document.objectives.flatMap(objective => objective.keyResults)) available.add(kr.reference);
  }
  const summary = summarizeReview({ projectId, trackerInstanceId: tracker, period: input, sampledAt,
    items, acceptance, okrDocuments: okr.documents, sourceAvailable: ref => available.has(ref),
    diagnostics: [...okr.diagnostics, ...(acceptance.length ? ["artifact_source_availability_unverified"] : [])] });
  assertFencedPath(source.root, source.absolute);
  const existing = readBoundedFile(source.absolute, MAX_DOCUMENT_BYTES)?.content ?? null;
  const draft = renderReviewDraft(summary, existing, input.notes);
  if (Buffer.byteLength(draft.content) > MAX_DOCUMENT_BYTES) {
    throw new McpSkillsError("Review draft exceeds document size limit", 413, "payload_too_large");
  }
  const digest = reviewDigest(JSON.stringify({
    projectId, workspaceId: source.ctx.definition!.workspaceId,
    root: fs.realpathSync(source.root), definition: source.ctx.definition!.definition,
    items, acceptance, okr: okr.documents, diagnostics: okr.diagnostics,
    path: source.relative, existing, content: draft.content, period: source.period,
  }));
  return { source, summary, draft, digest, existing };
}

export async function validateProjectReviewCandidate(userId: string, projectId: string,
  input: ReviewDraftInput, deps: PmCouplingDeps = {}) {
  await candidate(userId, projectId, input, Date.now(), deps);
}

export async function previewProjectReview(userId: string, projectId: string, input: ReviewDraftInput, deps: PmCouplingDeps = {}) {
  if (!input || (input.notes !== undefined && typeof input.notes !== "string")) {
    throw new McpSkillsError("Invalid review input", 400, "validation_failed");
  }
  const normalized: ReviewDraftInput = { startDate: input.startDate, endDate: input.endDate,
    timeZone: input.timeZone, ...(input.notes === undefined ? {} : { notes: input.notes }) };
  const sampledAt = Date.now();
  const result = await candidate(userId, projectId, normalized, sampledAt, deps);
  for (const [id, entry] of pending) if (entry.expires <= sampledAt) pending.delete(id);
  if (pending.size >= 256) throw new McpSkillsError("Too many pending review previews", 429, "rate_limited");
  const previewId = crypto.randomUUID();
  pending.set(previewId, { userId, projectId, input: normalized, sampledAt, digest: result.digest, expires: sampledAt + TTL });
  return { previewId, path: result.source.relative, previewDigest: result.digest,
    expectedDigest: result.existing === null ? null : reviewDigest(result.existing),
    summary: result.summary, ...result.draft, requiresConfirmation: true as const };
}

export async function saveProjectReview(userId: string, projectId: string, input: {
  previewId: string; previewDigest: string; confirm: boolean;
}, deps: PmCouplingDeps = {}) {
  const entry = pending.get(input.previewId);
  if (!entry || entry.userId !== userId || entry.projectId !== projectId || entry.expires <= Date.now()) {
    throw new McpSkillsError("Review preview expired or unavailable; generate a new preview", 409, "review_preview_unavailable");
  }
  if (input.confirm !== true || input.previewDigest !== entry.digest) {
    throw new McpSkillsError("Explicit matching preview confirmation required", 400, "validation_failed");
  }
  // Claim once before any async work. Unknown writes cannot reuse this preview.
  pending.delete(input.previewId);
  const result = await candidate(userId, projectId, entry.input, entry.sampledAt, deps);
  if (result.digest !== entry.digest) {
    throw new McpSkillsError("Review sources or draft changed; compare a new preview", 409, "revision_conflict");
  }
  assertFencedPath(result.source.root, result.source.absolute);
  const current = readBoundedFile(result.source.absolute, MAX_DOCUMENT_BYTES)?.content ?? null;
  if (current !== result.existing) throw new McpSkillsError("Review document changed", 409, "revision_conflict");
  if (result.draft.changed) {
    if (current === null) {
      fs.mkdirSync(path.dirname(result.source.absolute), { recursive: true });
      assertFencedPath(result.source.root, result.source.absolute);
      const temporary = path.join(path.dirname(result.source.absolute), `.review-${crypto.randomUUID()}.tmp`);
      try {
        fs.writeFileSync(temporary, result.draft.content, { flag: "wx", mode: 0o644 });
        // A concurrently created document must never be overwritten.
        fs.linkSync(temporary, result.source.absolute);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw new McpSkillsError("Review document was created externally", 409, "revision_conflict");
        }
        throw error;
      } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
    } else {
      atomicWriteFile(result.source.absolute, result.draft.content, fs.statSync(result.source.absolute).mode & 0o777);
    }
    getProjectDocumentIndex(userId, projectId).notify();
  }
  return { saved: true as const, path: result.source.relative,
    digest: reviewDigest(result.draft.content), changed: result.draft.changed };
}
