import type { HostKind } from './hosts';

export interface MemoryIndexQuery {
  projectId: string | null;
  hostId: string | null;
  provider: string | null;
  q: string | null;
  limit: number;
}

export interface MemoryIndexEntry {
  id: string;
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  hostName: string;
  workspaceCwd: string;
  title: string;
  source: string;
  date: string;
  appliesTo: string;
  status: 'active' | 'stale';
  staleReason: string | null;
  summary: string;
  line: number;
}

export interface MemoryIndexSource {
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  hostName: string;
  hostKind: HostKind | null;
  hostProviders: string[];
  workspaceCwd: string;
  branch: string | null;
  status: 'ok' | 'empty' | 'error' | 'skipped';
  skipReason: string | null;
  skipDetail: string | null;
  errorCode: string | null;
  error: string | null;
  document: {
    status: 'present' | 'missing' | 'error';
    bytes: number | null;
    truncated: boolean;
    entryCount: number;
    diagnosticCount: number;
  } | null;
  entryCount: number;
  truncated: boolean;
}

export interface MemoryIndexResponse {
  revision: 'memory-cross-project-index-v1';
  readOnly: true;
  writeAuthority: 'none';
  automaticWrite: false;
  computedAt: number;
  query: MemoryIndexQuery;
  limits: {
    maxWorkspaces: number;
    maxEntriesPerWorkspace: number;
    maxEntries: number;
    maxSummaryChars: number;
    maxKeywordChars: number;
    maxIdChars: number;
    maxProviderChars: number;
    maxDocumentBytes: number;
  };
  boundaries: {
    userOnly: true;
    enabledHostsOnly: true;
    verifiedWorkspacesOnly: true;
    userHomeReads: false;
    arbitraryDirectoryTraversal: false;
    documentFullText: false;
    fileWrites: false;
    providerCalls: false;
  };
  sources: MemoryIndexSource[];
  entries: MemoryIndexEntry[];
  totals: {
    workspacesPlanned: number;
    workspacesScanned: number;
    skipped: number;
    errors: number;
    entriesMatched: number;
    entriesReturned: number;
    truncated: boolean;
  };
}

export interface UserMemoryIndexEntryReference {
  id: string;
  workspaceId: string;
  projectId: string | null;
  projectName: string | null;
  hostId: string;
  hostName: string;
  workspaceCwd: string;
  branch: string | null;
  title: string;
  source: string;
  date: string;
  appliesTo: string;
  status: 'active' | 'stale';
  staleReason: string | null;
  line: number;
  reference: string;
}

export interface UserMemoryIndexWorkspaceReference {
  workspaceId: string;
  projectId: string | null;
  projectName: string | null;
  hostId: string;
  hostName: string;
  hostKind: HostKind | null;
  workspaceCwd: string;
  branch: string | null;
  status: 'ok' | 'empty' | 'error' | 'skipped';
  entryCount: number;
}

export interface UserMemoryIndexExcludedWorkspace {
  workspaceId: string;
  hostId: string;
  status: 'skipped';
  skipReason: string | null;
}

export interface UserMemoryIndexPreview {
  version: 'user-memory-index-v1';
  generatedFrom: {
    source: 'memory-cross-project-index-v1';
    computedAt: number;
    query: MemoryIndexQuery;
    workspaces: UserMemoryIndexWorkspaceReference[];
    excluded: UserMemoryIndexExcludedWorkspace[];
    totals: MemoryIndexResponse['totals'];
  };
  entries: UserMemoryIndexEntryReference[];
  markdown: string;
  hash: string;
  stats: {
    bytes: number;
    lines: number;
    entries: number;
    totalEntries: number;
    omittedEntries: number;
    workspaces: number;
    totalWorkspaces: number;
    truncated: boolean;
  };
  limits: { maxBytes: number; maxLines: number };
  boundaries: {
    userOnly: true;
    enabledHostsOnly: true;
    verifiedWorkspacesOnly: true;
    userHomeReads: false;
    arbitraryDirectoryTraversal: false;
    projectCheckoutWrites: false;
    documentBodyCopied: false;
    providerCalls: false;
  };
}

export interface UserMemoryIndexFileState {
  relativePath: string;
  present: boolean;
  state:
    | 'missing'
    | 'present'
    | 'symlink'
    | 'not_file'
    | 'too_large'
    | 'unreadable'
    | 'unsafe';
  hash: string;
  bytes: number | null;
}

export interface UserMemoryIndexResponse extends UserMemoryIndexPreview {
  readOnly: true;
  writeAuthority: 'none';
  automaticWrite: false;
  current: UserMemoryIndexFileState;
}

export interface UserMemoryIndexDiffIntent extends UserMemoryIndexPreview {
  document: {
    kind: 'user_memory_index';
    relativePath: 'MEMORY.md';
    scope: 'user';
    authority: 'index';
  };
  baseline: {
    state: UserMemoryIndexFileState['state'];
    hash: string;
    bytes: number | null;
  };
  baselineHash: string;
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
  };
}

export interface UserMemoryIndexApplyInput {
  confirm: true;
  baselineHash: string;
  indexHash?: string;
}

export interface UserMemoryIndexApplyReceipt {
  version: 'user-memory-index-apply-v1';
  document: {
    kind: 'user_memory_index';
    relativePath: 'MEMORY.md';
    scope: 'user';
    authority: 'index';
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
    lineCount: number;
    replacedAt: number;
    archivedSnapshotId: string | null;
    historyCount: number;
  };
}

export interface UserMemoryIndexHistorySnapshot {
  id: string;
  hash: string;
  bytes: number;
  replacedAt: number;
  current: boolean;
}

export interface UserMemoryIndexHistoryResponse {
  version: 'user-memory-index-history-v1';
  readOnly: true;
  writeAuthority: 'none';
  automaticWrite: false;
  current: {
    present: boolean;
    state: UserMemoryIndexFileState['state'];
    hash: string;
    bytes: number | null;
  };
  snapshots: UserMemoryIndexHistorySnapshot[];
  limit: number;
  boundaries: {
    userOnly: true;
    bodiesExposed: false;
    absolutePathsExposed: false;
    arbitraryDirectoryTraversal: false;
  };
}

export interface UserMemoryIndexRollbackInput {
  confirm: true;
  snapshotId: string;
  baselineHash: string;
}

export interface UserMemoryIndexRollbackReceipt {
  version: 'user-memory-index-rollback-v1';
  document: {
    kind: 'user_memory_index';
    relativePath: string;
    scope: 'user';
    authority: 'index';
  };
  applied: true;
  confirmation: 'explicit_user_confirmation';
  writeAuthority: 'confirmed_user';
  automaticWrite: false;
  audit: {
    beforeHash: string;
    restoredHash: string;
    snapshotId: string;
    beforeBytes: number | null;
    restoredBytes: number;
    replacedAt: number;
    archivedSnapshotId: string | null;
    historyCount: number;
  };
}
