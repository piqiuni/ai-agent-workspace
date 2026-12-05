import { jsonBody, request } from './core';
import type {
  VaultExportResponse,
  VaultPreviewResponse,
  VaultRestoreReport,
  VaultRestoreRequest,
} from './types/vault';

export const vaultApi = {
  exportVault: () => request<VaultExportResponse>('/vault/export', jsonBody({})),
  previewVaultRestore: (bundle: unknown) =>
    request<VaultPreviewResponse>('/vault/preview', jsonBody({ bundle })),
  restoreVault: (payload: VaultRestoreRequest) =>
    request<VaultRestoreReport>('/vault/restore', jsonBody(payload)),
};
