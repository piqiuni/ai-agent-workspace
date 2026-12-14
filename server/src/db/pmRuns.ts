import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { db, inImmediateTransaction } from "./core.js";
import { PmRunError, type PmRun, type PmRunEvent, type PmWorkItemIdentity,
  type WorkItemArchiveMetadata } from "../pm/pmRunTypes.js";

export function ensurePmRunTables(database: DatabaseSync): void {
  // Project/Host/workspace locators deliberately have no cascading foreign key:
  // deleting a locator must never delete execution evidence.
  database.exec(`
    CREATE TABLE IF NOT EXISTS pm_runs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(user_id, project_id, operation_id)
    );
    CREATE INDEX IF NOT EXISTS idx_pm_runs_project ON pm_runs(user_id, project_id, created_at);
    CREATE TABLE IF NOT EXISTS pm_run_events (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES pm_runs(id) ON DELETE CASCADE,
      source_event_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      event_json TEXT NOT NULL,
      UNIQUE(run_id, source_event_id),
      UNIQUE(run_id, revision)
    );
    CREATE TABLE IF NOT EXISTS pm_work_item_archive (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL,
      tracker_instance_id TEXT NOT NULL,
      native_ref TEXT NOT NULL,
      archived_at INTEGER NOT NULL,
      reason TEXT,
      PRIMARY KEY(user_id, project_id, tracker_instance_id, native_ref)
    );
  `);
}

function atomic<T>(operation: () => T): T {
  return db.isTransaction ? operation() : inImmediateTransaction(operation);
}

export function listPmRunEvents(userId: string, projectId: string, runId: string): PmRunEvent[] {
  const rows = db.prepare(`
    SELECT e.event_json FROM pm_run_events e JOIN pm_runs r ON r.id = e.run_id
    WHERE r.user_id = ? AND r.project_id = ? AND r.id = ? ORDER BY e.revision
  `).all(userId, projectId, runId) as Array<{ event_json: string }>;
  return rows.map((row) => JSON.parse(row.event_json) as PmRunEvent);
}

function hydrate(userId: string, projectId: string, snapshotJson: string): PmRun {
  let run = JSON.parse(snapshotJson) as PmRun;
  for (const event of listPmRunEvents(userId, projectId, run.id)) {
    run = { ...run, ...event.patch, state: event.state, revision: event.revision };
  }
  return run;
}

export function getPmRun(userId: string, projectId: string, runId: string): PmRun | null {
  const row = db.prepare(`
    SELECT snapshot_json FROM pm_runs WHERE user_id = ? AND project_id = ? AND id = ?
  `).get(userId, projectId, runId) as { snapshot_json: string } | undefined;
  return row ? hydrate(userId, projectId, row.snapshot_json) : null;
}

export function findPmRunOperation(
  userId: string, projectId: string, operationId: string,
): { run: PmRun; digest: string } | null {
  const row = db.prepare(`
    SELECT snapshot_json, request_digest FROM pm_runs
    WHERE user_id = ? AND project_id = ? AND operation_id = ?
  `).get(userId, projectId, operationId) as {
    snapshot_json: string; request_digest: string;
  } | undefined;
  return row ? { run: hydrate(userId, projectId, row.snapshot_json), digest: row.request_digest } : null;
}

export function listPmRuns(userId: string, projectId: string): PmRun[] {
  const rows = db.prepare(`
    SELECT snapshot_json FROM pm_runs WHERE user_id = ? AND project_id = ?
    ORDER BY created_at DESC, id DESC
  `).all(userId, projectId) as Array<{ snapshot_json: string }>;
  return rows.map((row) => hydrate(userId, projectId, row.snapshot_json));
}

export function preparePmRun(
  userId: string, run: PmRun, digest: string,
): { run: PmRun; created: boolean } {
  return atomic(() => {
    const prior = findPmRunOperation(userId, run.projectId, run.operationId);
    if (prior) {
      if (prior.digest !== digest) {
        throw new PmRunError("Operation ID was already used for a different request",
          409, "idempotency_conflict", run.operationId);
      }
      return { run: prior.run, created: false };
    }
    db.prepare(`
      INSERT INTO pm_runs
      (id, user_id, project_id, operation_id, request_digest, snapshot_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(run.id, userId, run.projectId, run.operationId, digest, JSON.stringify(run), run.createdAt);
    appendPmRunEvent(userId, run.projectId, run.id, {
      sourceEventId: "prepared", kind: "prepared", state: "outcome_unknown",
      at: run.createdAt, source: "hub:start-work", patch: {},
    });
    return { run: getPmRun(userId, run.projectId, run.id)!, created: true };
  });
}

export function appendPmRunEvent(
  userId: string, projectId: string, runId: string,
  input: Omit<PmRunEvent, "id" | "runId" | "revision">,
  expectedRevision?: number,
): PmRunEvent {
  return atomic(() => {
    const run = getPmRun(userId, projectId, runId);
    if (!run) throw new PmRunError("Run not found", 404, "not_found");
    const prior = listPmRunEvents(userId, projectId, runId)
      .find((event) => event.sourceEventId === input.sourceEventId);
    if (prior) {
      const { id: _id, runId: _runId, revision: _revision, ...payload } = prior;
      if (JSON.stringify(payload) !== JSON.stringify(input)) {
        throw new PmRunError("Conflicting duplicate Run event", 409, "revision_conflict", run.operationId);
      }
      return prior;
    }
    if (expectedRevision !== undefined && run.revision !== expectedRevision) {
      throw new PmRunError("Run revision changed", 409, "revision_conflict", run.operationId);
    }
    if (["completed", "failed"].includes(run.state) && input.state !== run.state) {
      throw new PmRunError("Terminal execution evidence is immutable", 409,
        "revision_conflict", run.operationId);
    }
    const previousExecution = listPmRunEvents(userId, projectId, runId)
      .filter((event) => event.kind === "execution").at(-1);
    if (input.kind === "execution" && previousExecution && input.at < previousExecution.at) {
      throw new PmRunError("Execution evidence is older than the current revision",
        409, "revision_conflict", run.operationId);
    }
    const event: PmRunEvent = {
      ...input, id: `run-event_${crypto.randomUUID()}`, runId, revision: run.revision + 1,
    };
    db.prepare(`
      INSERT INTO pm_run_events (id, run_id, source_event_id, revision, event_json)
      VALUES (?, ?, ?, ?, ?)
    `).run(event.id, runId, event.sourceEventId, event.revision, JSON.stringify(event));
    return event;
  });
}

export function getWorkItemArchive(
  userId: string, identity: PmWorkItemIdentity,
): WorkItemArchiveMetadata {
  const row = db.prepare(`
    SELECT archived_at, reason FROM pm_work_item_archive
    WHERE user_id = ? AND project_id = ? AND tracker_instance_id = ? AND native_ref = ?
  `).get(userId, identity.projectId, identity.trackerInstanceId, identity.nativeRef) as {
    archived_at: number; reason: string | null;
  } | undefined;
  return { ...identity, state: row ? "archived" : "active",
    archivedAt: row?.archived_at ?? null, reason: row?.reason ?? null };
}

export function setWorkItemArchived(
  userId: string, identity: PmWorkItemIdentity, archived: boolean, reason: string | null,
): { archive: WorkItemArchiveMetadata; changed: boolean } {
  return atomic(() => {
    const previous = getWorkItemArchive(userId, identity);
    if ((previous.state === "archived") === archived) return { archive: previous, changed: false };
    if (archived) {
      db.prepare(`
        INSERT INTO pm_work_item_archive
        (user_id, project_id, tracker_instance_id, native_ref, archived_at, reason)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(userId, identity.projectId, identity.trackerInstanceId, identity.nativeRef,
        Date.now(), reason);
    } else {
      db.prepare(`DELETE FROM pm_work_item_archive
        WHERE user_id = ? AND project_id = ? AND tracker_instance_id = ? AND native_ref = ?
      `).run(userId, identity.projectId, identity.trackerInstanceId, identity.nativeRef);
    }
    return { archive: getWorkItemArchive(userId, identity), changed: true };
  });
}
