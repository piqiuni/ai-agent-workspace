import { jsonBody, request } from './core';
import type {
  CheckpointDiffResponse,
  CheckpointRestoreResponse,
  CodexSessionActionKind,
  CodexSessionActionResponse,
  TurnCheckpointsResponse,
} from './types/checkpoints';

function sessionBase(hostId: string, sessionId: string): string {
  return `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}`;
}

export const checkpointsApi = {
  listTurnCheckpoints: (hostId: string, sessionId: string, cwd?: string | null) => {
    const query = cwd ? `?cwd=${encodeURIComponent(cwd)}` : '';
    return request<TurnCheckpointsResponse>(`${sessionBase(hostId, sessionId)}/checkpoints${query}`);
  },
  diffTurnCheckpoint: (
    hostId: string,
    sessionId: string,
    turnKey: string,
    options?: { cwd?: string | null; compareTo?: string | null },
  ) => {
    const params = new URLSearchParams();
    if (options?.cwd) params.set('cwd', options.cwd);
    if (options?.compareTo) params.set('compareTo', options.compareTo);
    const qs = params.toString();
    return request<CheckpointDiffResponse>(
      `${sessionBase(hostId, sessionId)}/checkpoints/${encodeURIComponent(turnKey)}/diff${qs ? `?${qs}` : ''}`,
    );
  },
  restoreTurnCheckpoint: (
    hostId: string,
    sessionId: string,
    turnKey: string,
    payload: { cwd?: string | null; confirm: true },
  ) =>
    request<CheckpointRestoreResponse>(
      `${sessionBase(hostId, sessionId)}/checkpoints/${encodeURIComponent(turnKey)}/restore`,
      jsonBody({
        ...(payload.cwd ? { cwd: payload.cwd } : {}),
        confirm: payload.confirm,
      }),
    ),
  runCodexSessionAction: (
    hostId: string,
    sessionId: string,
    payload: { action: CodexSessionActionKind; turnId?: string | null; cwd?: string | null },
  ) =>
    request<CodexSessionActionResponse>(
      `${sessionBase(hostId, sessionId)}/codex-action`,
      jsonBody({
        action: payload.action,
        ...(payload.turnId ? { turnId: payload.turnId } : {}),
        ...(payload.cwd ? { cwd: payload.cwd } : {}),
      }),
    ),
};
