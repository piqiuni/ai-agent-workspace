const PRESERVED_CATALOG_ERRORS = new Set([
  'model_catalog_permission_denied',
  'model_catalog_unsupported',
  'model_catalog_incompatible',
  'model_catalog_offline',
  'model_catalog_unknown',
]);

export function catalogStartErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return PRESERVED_CATALOG_ERRORS.has(message) ? message : 'model_catalog_unavailable';
}
