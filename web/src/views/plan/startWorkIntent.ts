import { ApiError, type PmStartWorkResult } from '../../lib/api';

export interface StartWorkRequest {
  mode: 'primary' | 'worktree'; workspaceId: string; branchName?: string;
  baseBranch?: string; operationId: string;
}
export interface StartWorkIntent {
  request: StartWorkRequest;
  result?: PmStartWorkResult;
}
export function startIntentKey(userId: string, projectId: string, tracker: string, ref: string): string {
  return `pm-start:${JSON.stringify([userId, projectId, tracker, ref])}`;
}
export function readStartIntent(key: string): StartWorkIntent | null {
  const value = sessionStorage.getItem(key);
  if (!value) return null;
  const parsed = JSON.parse(value) as StartWorkIntent;
  if (!parsed || !parsed.request || typeof parsed.request.operationId !== 'string' || !parsed.request.operationId ||
      typeof parsed.request.workspaceId !== 'string' || !parsed.request.workspaceId ||
      !['primary', 'worktree'].includes(parsed.request.mode) ||
      ['branchName', 'baseBranch'].some(field => {
        const value = parsed.request[field as 'branchName'];
        return value !== undefined && typeof value !== 'string';
      }) || (parsed.result && (!parsed.result.taskWorkspace?.id || typeof parsed.result.composerDraft !== 'string'))) {
    throw new Error('Invalid stored start intent');
  }
  return parsed;
}
export function knownStartRejection(cause: unknown): boolean {
  return cause instanceof ApiError &&
    ['validation_failed', 'not_found', 'work_item_archived', 'unauthorized', 'forbidden'].includes(cause.code ?? '');
}
