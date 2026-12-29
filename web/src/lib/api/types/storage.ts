export type StorageAgentId = 'codex' | 'agy' | 'claude' | 'paseo' | 'sovrel';
export type StoragePathStatus = 'observed' | 'not_found' | 'permission_denied' | 'unknown';

export interface StorageCategoryEntry {
  id: string;
  agent: StorageAgentId;
  labelKey: string;
  path: string;
  bytes: number;
  fileCount: number;
  cleanable: boolean;
  protectedReasonKey: string | null;
}

export interface AgentStorageBucket {
  agent: StorageAgentId;
  rootPath: string;
  exists: boolean;
  pathStatus: StoragePathStatus;
  observedPaths: string[];
  totalBytes: number;
  reclaimableBytes: number;
  protectedBytes: number;
  fileCount: number;
  categories: StorageCategoryEntry[];
}

export interface DeviceStorageReport {
  hostId: string;
  hostName: string;
  hostKind: string;
  scannedAt: number;
  scanMethod: 'local-fs' | 'ssh-python' | 'ssh-du';
  homeDir: string | null;
  totalBytes: number;
  reclaimableBytes: number;
  protectedBytes: number;
  agents: AgentStorageBucket[];
  warnings: string[];
  stale?: boolean;
  refreshing?: boolean;
}

export interface StorageCleanupItemResult {
  categoryId: string;
  freedBytes: number;
  removedFiles: number;
  error?: string;
}

export interface DeviceStorageCleanupResponse {
  hostId: string;
  freedBytes: number;
  removedFiles: number;
  results: StorageCleanupItemResult[];
}

export type StoragePolicyAgent = 'codex' | 'claude' | 'agy';
export type StoragePolicyAction = 'archive' | 'delete-archived' | 'delete-brain-artifacts';

export interface StorageRetentionPolicy {
  agent: StoragePolicyAgent;
  retainDays: number;
  maxHistory: number;
  action: StoragePolicyAction;
}

export interface StoragePolicyFilePreview {
  relativePath: string;
  bytes: number;
  modifiedAt: number;
  sessionId: string | null;
}

export interface StoragePolicyPreview {
  hostId: string;
  agent: StoragePolicyAgent;
  supported: boolean;
  reason: string | null;
  action: StoragePolicyAction;
  retainDays: number;
  maxHistory: number;
  scannedAt: number;
  root: string | null;
  totalFiles: number;
  totalBytes: number;
  keepFiles: number;
  keepBytes: number;
  archiveFiles: number;
  archiveBytes: number;
  excludedActive: number;
  excludedRecent: number;
  files: StoragePolicyFilePreview[];
  warnings: string[];
}

export interface StoragePolicyExecuteResponse {
  hostId: string;
  agent: StoragePolicyAgent;
  action: StoragePolicyAction;
  archivedFiles: number;
  archivedBytes: number;
  deletedFiles: number;
  deletedBytes: number;
  skippedActive: number;
  skippedProtected: number;
  archiveDir: string | null;
  warnings: string[];
  report: DeviceStorageReport;
}
