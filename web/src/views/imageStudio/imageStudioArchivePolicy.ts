import type { ImageStudioItemPublic } from '../../lib/api';

// Browser downloads retain the response Blob until the navigation consumes it.
// Keep the UI selection below a conservative bound while the server API remains
// able to accept larger archives from non-browser clients.
export const IMAGE_STUDIO_BROWSER_ARCHIVE_MAX_BYTES = 64 * 1024 * 1024;

export interface ImageStudioArchiveSelection {
  ids: string[];
  bytes: number;
  exceedsBrowserLimit: boolean;
}

export function visibleImageStudioArchiveSelection(
  items: readonly ImageStudioItemPublic[],
  selectedIds: readonly string[],
): ImageStudioArchiveSelection {
  const selected = new Set(selectedIds);
  const visible = items.filter((item) => selected.has(item.id));
  const bytes = visible.reduce((sum, item) => sum + Math.max(0, item.bytes), 0);
  return {
    ids: visible.map((item) => item.id),
    bytes,
    exceedsBrowserLimit: bytes > IMAGE_STUDIO_BROWSER_ARCHIVE_MAX_BYTES,
  };
}
