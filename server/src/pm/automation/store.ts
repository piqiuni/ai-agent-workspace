import type { DatabaseSync } from "node:sqlite";
import type { AutomationRule, AutomationRun } from "./types.js";

export function ensureAutomationSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS pm_automation_rules (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, project_id TEXT NOT NULL,
      revision INTEGER NOT NULL, rule_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS pm_automation_owner
      ON pm_automation_rules(user_id, project_id);
    CREATE TABLE IF NOT EXISTS pm_automation_runs (
      id TEXT PRIMARY KEY, rule_id TEXT NOT NULL, occurrence TEXT NOT NULL,
      run_json TEXT NOT NULL, UNIQUE(rule_id, occurrence)
    );
  `);
}

export function readRules(database: DatabaseSync, userId?: string, projectId?: string): AutomationRule[] {
  const exists = database.prepare("SELECT 1 FROM sqlite_master WHERE name='pm_automation_rules'").get();
  if (!exists) return [];
  const rows = userId === undefined
    ? database.prepare("SELECT rule_json FROM pm_automation_rules").all()
    : database.prepare("SELECT rule_json FROM pm_automation_rules WHERE user_id=? AND project_id=?")
      .all(userId, projectId!);
  return rows.map(row => JSON.parse(String(row.rule_json)) as AutomationRule);
}

export function writeRule(database: DatabaseSync, rule: AutomationRule, expectedRevision?: number): boolean {
  ensureAutomationSchema(database);
  if (expectedRevision === undefined) {
    database.prepare("INSERT INTO pm_automation_rules VALUES (?,?,?,?,?)")
      .run(rule.id, rule.userId, rule.projectId, rule.revision, JSON.stringify(rule));
    return true;
  }
  return database.prepare(`UPDATE pm_automation_rules SET revision=?,rule_json=?
    WHERE id=? AND user_id=? AND project_id=? AND revision=?`)
    .run(rule.revision, JSON.stringify(rule), rule.id, rule.userId, rule.projectId, expectedRevision).changes === 1;
}

export function claimRun(database: DatabaseSync, run: AutomationRun): boolean {
  ensureAutomationSchema(database);
  return database.prepare("INSERT OR IGNORE INTO pm_automation_runs VALUES (?,?,?,?)")
    .run(run.id, run.ruleId, run.occurrence, JSON.stringify(run)).changes === 1;
}

export function updateRun(database: DatabaseSync, run: AutomationRun): void {
  database.prepare("UPDATE pm_automation_runs SET run_json=? WHERE id=?")
    .run(JSON.stringify(run), run.id);
}

export function recoverPendingRuns(database: DatabaseSync): void {
  const exists = database.prepare("SELECT 1 FROM sqlite_master WHERE name='pm_automation_runs'").get();
  if (!exists) return;
  database.exec(`UPDATE pm_automation_runs
    SET run_json=json_set(run_json,'$.status','unknown','$.reason','interrupted_no_replay')
    WHERE json_extract(run_json,'$.status')='pending'`);
}

export function readRuns(database: DatabaseSync, ruleId: string): AutomationRun[] {
  const exists = database.prepare("SELECT 1 FROM sqlite_master WHERE name='pm_automation_runs'").get();
  if (!exists) return [];
  return database.prepare("SELECT run_json FROM pm_automation_runs WHERE rule_id=? ORDER BY rowid DESC LIMIT 100")
    .all(ruleId).map(row => JSON.parse(String(row.run_json)) as AutomationRun);
}
