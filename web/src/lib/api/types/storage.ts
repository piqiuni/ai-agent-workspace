export type StorageAgentId = 'codex' | 'agy' | 'claude' | 'paseo' | 'sovrel';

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
  totalBytes: number;
  reclaimableBytes: number;
  protectedBytes: number;
  agents: AgentStorageBucket[];
  warnings: string[];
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
