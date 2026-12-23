import type { DatabaseSync } from "node:sqlite";

export function ensureMediaRefSchema(database: DatabaseSync): void {
  const columns = new Set(
    (
      database.prepare("PRAGMA table_info(media_refs)").all() as Array<{
        name: string;
      }>
    ).map((column) => column.name),
  );
  if (!columns.has("scope")) {
    database.exec("ALTER TABLE media_refs ADD COLUMN scope TEXT NOT NULL DEFAULT 'upload'");
    // Pre-scope tokens could point at arbitrary Host paths and cannot be
    // reclassified safely. Revoke the handles without touching the files.
    database.exec("DELETE FROM media_refs");
  }
  if (!columns.has("workspace_id")) {
    database.exec("ALTER TABLE media_refs ADD COLUMN workspace_id TEXT");
  }
  for (const column of [
    "session_id",
    "device_id",
    "connection_id",
    "connection_epoch",
  ]) {
    if (!columns.has(column)) {
      database.exec(`ALTER TABLE media_refs ADD COLUMN ${column} TEXT`);
    }
  }
}
