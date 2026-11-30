import type { DatabaseSync } from "node:sqlite";

export interface RuntimeDbFixtureInput {
  executionId: string;
  userId: string;
  delegationId: string;
  providerId: string;
  hostId: string;
  workspaceId: string;
  adapterVersion: string | null;
  now?: number;
}

/** Seeds otherwise unreachable runtime rows for persistence/projection tests only. */
export function seedRuntimeDbFixture(db: DatabaseSync, input: RuntimeDbFixtureInput): void {
  const now = input.now ?? Date.now();
  db.prepare(
    `INSERT INTO delegation_runtime_runs
       (execution_id, user_id, delegation_id, provider_id, host_id, workspace_id,
        state, revision, cancel_epoch, adapter_version, capability_evidence_json,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'queued', 0, 0, ?, NULL, ?, ?)`,
  ).run(
    input.executionId,
    input.userId,
    input.delegationId,
    input.providerId,
    input.hostId,
    input.workspaceId,
    input.adapterVersion,
    now,
    now,
  );
}
