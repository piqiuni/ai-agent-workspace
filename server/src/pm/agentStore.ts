import { db } from "../db/core.js";

export interface PmAgentAudit {
  at: number;
  proposalId: string;
  provider: string;
  event: "confirmed" | "completed" | "outcome_unknown" | "cancelled";
  actionCount: number;
}

// Only explicit confirmation initializes this metadata table.
export function appendAgentAudit(userId: string, projectId: string, entry: PmAgentAudit): void {
  db.exec(`CREATE TABLE IF NOT EXISTS pm_agent_audit (
    id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, project_id TEXT NOT NULL,
    at INTEGER NOT NULL, proposal_id TEXT NOT NULL, provider TEXT NOT NULL,
    event TEXT NOT NULL, action_count INTEGER NOT NULL
  )`);
  db.prepare(`INSERT INTO pm_agent_audit
    (user_id, project_id, at, proposal_id, provider, event, action_count)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(userId, projectId, entry.at, entry.proposalId, entry.provider, entry.event, entry.actionCount);
}

export function listAgentAudit(userId: string, projectId: string): PmAgentAudit[] {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pm_agent_audit'").get()) return [];
  return (db.prepare(`SELECT at, proposal_id, provider, event, action_count
    FROM pm_agent_audit WHERE user_id = ? AND project_id = ? ORDER BY id DESC LIMIT 100`)
    .all(userId, projectId) as Array<Record<string, unknown>>).map(row => ({
    at: Number(row.at), proposalId: String(row.proposal_id), provider: String(row.provider),
    event: row.event as PmAgentAudit["event"], actionCount: Number(row.action_count),
  }));
}

/** Read existing human evidence without initializing the artifact ledger. */
export function readAgentAcceptance(userId: string, projectId: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pm_artifact_acceptance'").get()) return [];
  const rows = db.prepare(`SELECT event_json FROM pm_artifact_acceptance
    WHERE user_id = ? AND project_id = ? ORDER BY rowid DESC LIMIT 500`)
    .all(userId, projectId) as Array<{ event_json: string }>;
  return rows.map(row => {
    const event = JSON.parse(row.event_json);
    return { eventId: String(event.eventId), targetRef: String(event.targetRef),
      versionRef: String(event.versionRef), action: String(event.action),
      at: Number(event.at), targetAcceptEventId: event.targetAcceptEventId as string | null };
  });
}
