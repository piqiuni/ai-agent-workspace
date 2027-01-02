import type { DatabaseSync } from "node:sqlite";

/** Converge legacy Codex input ownership rows without rewriting live state. */
export function ensureCodexInputSchema(database: DatabaseSync): void {
  const columns = new Set(
    (database.prepare("PRAGMA table_info(codex_input_ownership)").all() as Array<{ name: string }>)
      .map((column) => column.name),
  );
  if (!columns.has("state")) {
    database.exec(
      `ALTER TABLE codex_input_ownership ADD COLUMN state TEXT NOT NULL DEFAULT 'ready'
        CHECK (state IN ('ready', 'reserved', 'dispatching', 'switching', 'outcome_unknown'))`,
    );
  }
  if (!columns.has("operation_id")) {
    database.exec("ALTER TABLE codex_input_ownership ADD COLUMN operation_id TEXT");
  }
  if (!columns.has("owner_epoch")) {
    database.exec("ALTER TABLE codex_input_ownership ADD COLUMN owner_epoch INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.has("permission_mode")) {
    try {
      database.exec(
        `ALTER TABLE codex_input_ownership ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'unknown'
          CHECK (permission_mode IN ('unknown', 'default', 'readonly', 'workspace', 'full'))`,
      );
    } catch (error) {
      if (!/duplicate column name:\s*permission_mode/i.test(String((error as Error).message ?? error))) {
        throw error;
      }
    }
  }
  if (columns.has("unresolved_operation")) {
    database.exec(`
      UPDATE codex_input_ownership
      SET state = 'outcome_unknown', operation_id = unresolved_operation
      WHERE unresolved_operation IS NOT NULL
    `);
  }
}
