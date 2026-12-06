export type CheckpointKind = 'turn' | 'pre-restore';

export interface TurnCheckpointSummary {
  turnKey: string;
  ref: string;
  commitOid: string;
  createdAt: number;
  label: string;
  kind: CheckpointKind;
  filesChanged: number;
}

export interface TurnCheckpointsResponse {
  supported: boolean;
  isGitRepo: boolean;
  repoRoot: string | null;
  reason?: string;
  checkpoints: TurnCheckpointSummary[];
}

export interface CheckpointDiffFile {
  path: string;
  status: string;
  additions: number;
  deletions: number;
}

export interface CheckpointDiffResponse {
  turnKey: string;
  ref: string;
  commitOid: string;
  compareTo: string;
  files: CheckpointDiffFile[];
  diff: string;
  truncated: boolean;
  totalBytes: number;
  stats: {
    filesChanged: number;
    insertions: number;
    deletions: number;
  };
}

export interface CheckpointRestoreResponse {
  ok: true;
  restoredRef: string;
  restoredTurnKey: string;
  backupRef: string;
  backupTurnKey: string;
  restoredFilesCount: number;
}

export type CodexSessionActionKind = 'compact' | 'revert';

export interface CodexSessionActionResponse {
  ok: true;
  action: CodexSessionActionKind;
  threadId: string;
  method: 'thread/compact/start' | 'thread/revert';
  result: unknown;
}
