export interface MemoryDocumentSummary {
  kind: 'rules' | 'project_memory';
  relativePath: string;
  status: 'present' | 'missing' | 'unsupported' | 'error';
  bytes: number | null;
  truncated: boolean;
  entryCount: number | null;
  error: string | null;
}

export interface MemoryScopeResponse {
  revision: 'memory-scope-v1';
  readOnly: true;
  writeAuthority: 'none';
  automaticWrite: false;
  scope: {
    workspaceId: string;
    projectId: string | null;
    hostId: string;
    root: string;
    pathAuthority: 'verified_workspace';
  };
  index: {
    revision: 'memory-index-v1';
    documents: MemoryDocumentSummary[];
    entries: Array<{
      id: string;
      title: string;
      source: string;
      date: string;
      appliesTo: string;
      status: 'active' | 'stale';
      staleReason: string | null;
      line: number;
    }>;
    diagnostics: Array<{ line: number; message: string }>;
    boundaries: {
      crossProjectReads: false;
      crossHostReads: false;
      userHomeReads: false;
      fileWrites: false;
      providerCalls: false;
    };
  };
}

export interface MemoryDiffLine {
  kind: 'context' | 'added' | 'removed';
  text: string;
}

export interface MemoryDiffIntent {
  revision: 'memory-diff-intent-v1';
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  document: {
    kind: 'rules' | 'project_memory';
    relativePath: string;
    scope: 'workspace';
  };
  currentReadable: boolean;
  currentBytes: number | null;
  proposedBytes: number;
  baseline: {
    state: 'present' | 'missing' | 'truncated' | 'unreadable';
    hash: string | null;
  };
  proposedHash: string;
  diff: {
    revision: 'memory-diff-v1';
    changed: boolean;
    beforeBytes: number;
    afterBytes: number;
    truncated: boolean;
    lines: MemoryDiffLine[];
  };
  apply: 'blocked';
  writeAuthority: 'none';
  automaticWrite: false;
  requiresHumanConfirmation: true;
  reason: 'memory_writes_require_human_confirmation';
  applyEndpoint: {
    method: 'POST';
    path: string;
    requiresBaselineHash: true;
  };
}

export interface MemoryApplyInput {
  document: 'PROJECT_MEMORY.md';
  content: string;
  baselineHash: string;
}

export interface MemoryApplyReceipt {
  revision: 'memory-apply-v1';
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  document: {
    kind: 'project_memory';
    relativePath: 'PROJECT_MEMORY.md';
    scope: 'workspace';
  };
  applied: true;
  confirmation: 'explicit_user_confirmation';
  writeAuthority: 'confirmed_user';
  automaticWrite: false;
  audit: {
    previouslyPresent: boolean;
    oldHash: string | null;
    newHash: string;
    oldBytes: number | null;
    newBytes: number;
    entryCount: number;
    diagnosticCount: number;
    replacedAt: number;
  };
}

export interface MemoryEntryStaleIntent {
  revision: 'memory-entry-stale-intent-v1';
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  document: {
    kind: 'project_memory';
    relativePath: 'PROJECT_MEMORY.md';
    scope: 'workspace';
  };
  entry: {
    id: string;
    title: string;
    line: number;
    status: 'active' | 'stale';
    staleReason: string | null;
  };
  targetEntryId: string;
  patch: {
    entryId: string;
    title: string;
    line: number;
    operation: 'mark_stale';
    previousStatus: 'active' | 'stale';
    status: 'stale';
    previousStaleReason: string | null;
    staleReason: string | null;
    changed: boolean;
    changes: Array<{
      kind: 'added' | 'removed' | 'replaced';
      line: number | null;
      before: string | null;
      after: string | null;
    }>;
  };
  baseline: {
    state: 'present';
    hash: string;
    bytes: number;
  };
  baselineHash: string;
  baselineBytes: number;
  intentHash: string;
  proposedHash: string;
  proposedBytes: number;
  diff: {
    revision: 'memory-diff-v1';
    changed: boolean;
    beforeBytes: number;
    afterBytes: number;
    truncated: boolean;
    lines: MemoryDiffLine[];
  };
  apply: 'blocked';
  writeAuthority: 'none';
  automaticWrite: false;
  requiresHumanConfirmation: true;
  reason: 'memory_writes_require_human_confirmation';
  applyEndpoint: {
    method: 'POST';
    path: string;
    requiresConfirm: true;
    requiresBaselineHash: true;
    intentHashOptional: true;
  };
}

export interface MemoryEntryStaleApplyInput {
  confirm: true;
  baselineHash: string;
  intentHash?: string;
  reason?: string;
  line?: number;
}

export interface MemoryEntryStaleApplyReceipt {
  revision: 'memory-entry-stale-apply-v1';
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  document: {
    kind: 'project_memory';
    relativePath: 'PROJECT_MEMORY.md';
    scope: 'workspace';
  };
  entry: {
    id: string;
    title: string;
    line: number;
    status: 'stale';
    staleReason: string | null;
  };
  applied: boolean;
  unchanged: boolean;
  confirmation: 'explicit_user_confirmation';
  writeAuthority: 'confirmed_user';
  automaticWrite: false;
  reason: 'entry_marked_stale' | 'entry_already_stale';
  audit: {
    previouslyPresent: true;
    oldHash: string;
    newHash: string;
    oldBytes: number;
    newBytes: number;
    entryCount: number;
    diagnosticCount: number;
    changedLines: number;
    otherLinesPreserved: true;
    replacedAt: number | null;
  };
}
