import { db } from "../../db/core.js";
import { ContextError, type ContextOverlay } from "./types.js";

function exists(): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pm_context_overlays'").get());
}

export function readContextOverlays(userId: string, projectId: string): ContextOverlay[] {
  if (!exists()) return [];
  const rows = db.prepare("SELECT overlay_json FROM pm_context_overlays WHERE user_id = ? AND project_id = ?")
    .all(userId, projectId) as Array<{ overlay_json: string }>;
  return rows.map(row => JSON.parse(row.overlay_json) as ContextOverlay);
}

/** Explicit user metadata only; source bodies are never stored in this table. */
export function writeContextOverlay(
  userId: string, projectId: string, input: Omit<ContextOverlay, "revision">, expectedRevision: number,
): ContextOverlay {
  db.exec(`CREATE TABLE IF NOT EXISTS pm_context_overlays (
    user_id TEXT NOT NULL, project_id TEXT NOT NULL, source_ref TEXT NOT NULL,
    overlay_json TEXT NOT NULL, PRIMARY KEY(user_id, project_id, source_ref))`);
  const current = readContextOverlays(userId, projectId).find(entry => entry.sourceRef === input.sourceRef);
  if ((current?.revision ?? 0) !== expectedRevision) {
    throw new ContextError("Candidate metadata changed", 409, "revision_conflict");
  }
  const overlay = { ...input, revision: expectedRevision + 1 };
  db.prepare(`INSERT INTO pm_context_overlays VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id, project_id, source_ref) DO UPDATE SET overlay_json = excluded.overlay_json`)
    .run(userId, projectId, input.sourceRef, JSON.stringify(overlay));
  return overlay;
}
