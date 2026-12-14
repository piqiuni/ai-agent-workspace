import type { WorkItemPatch, WorkItemPriority, WorkItemStatus } from '../../../lib/api/types/pm';
import type { TaskRow } from './model';

export interface BulkChange { status?: WorkItemStatus; priority?: WorkItemPriority }
export type BulkBlock = 'github_conditional_unsupported' | 'missing_revision' | 'diagnostic' | 'unknown_write';
export interface BulkPreview {
  row: TaskRow;
  patch: WorkItemPatch;
  blocked: BulkBlock | null;
}
export type BulkOutcome = 'saved' | 'conflict' | 'rejected' | 'unknown' | 'readonly';
export interface BulkResult { key: string; outcome: BulkOutcome; message?: string }
export function previewBulk(rows: readonly TaskRow[], selected: ReadonlySet<string>, change: BulkChange,
  unknownWrites: ReadonlySet<string>): BulkPreview[] {
  return rows.filter(row => selected.has(row.key)).map(row => {
    const blocked: BulkBlock | null = unknownWrites.has(row.key) ? 'unknown_write'
      : row.tracker !== 'markdown' ? 'github_conditional_unsupported'
      : !row.item.contentDigest ? 'missing_revision'
      : row.item.diagnostics?.length ? 'diagnostic' : null;
    return { row, blocked, patch: { ...change,
      expectedDigest: row.item.contentDigest, expectedUpdatedAt: row.item.updatedAt } };
  });
}
/** Caller persists the unknown fence before sending; no outcome schedules a retry. */
export async function executeBulk(preview: readonly BulkPreview[], options: {
  allowed: (row: TaskRow) => boolean;
  fence: (key: string) => void;
  clearFence: (key: string) => void;
  write: (row: TaskRow, patch: WorkItemPatch) => Promise<unknown>;
}): Promise<BulkResult[]> {
  const results: BulkResult[] = [];
  for (const entry of preview) {
    const key = entry.row.key;
    if (entry.blocked || !options.allowed(entry.row)) {
      results.push({ key, outcome: 'readonly', message: entry.blocked ?? 'access_changed' }); continue;
    }
    try { options.fence(key); }
    catch { results.push({ key, outcome: 'rejected', message: 'storage_unavailable' }); continue; }
    try {
      await options.write(entry.row, entry.patch);
      options.clearFence(key);
      results.push({ key, outcome: 'saved' });
    } catch (error) {
      const status = error && typeof error === 'object' && 'status' in error ? Number(error.status) : 0;
      const known = status >= 400 && status < 500;
      if (known) {
        try { options.clearFence(key); }
        catch {
          results.push({ key, outcome: status === 409 ? 'conflict' : 'rejected', message: 'storage_unavailable' });
          continue;
        }
      }
      results.push({ key, outcome: status === 409 ? 'conflict' : known ? 'rejected' : 'unknown' });
    }
  }
  return results;
}
