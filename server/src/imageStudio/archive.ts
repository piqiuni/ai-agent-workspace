import fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { ImageStudioError } from "./types.js";
import { planStoredZip, streamStoredZip, type ImageStudioZipInput } from "./zip.js";

const MAX_ARCHIVE_ITEMS = 24;
const MAX_ARCHIVE_BYTES = 200 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;

export interface ImageStudioArchiveResolvedItem {
  id: string;
  batchId: string;
  absolutePath: string;
  filename: string;
}

export interface ImageStudioArchivePlan {
  filename: string;
  itemCount: number;
  contentLength: number;
  stream: AsyncIterable<Buffer>;
  close: () => Promise<void>;
}

async function closeHandles(handles: readonly FileHandle[]): Promise<void> {
  await Promise.allSettled(handles.map((handle) => handle.close()));
}

async function* readHandle(handle: FileHandle, size: number): AsyncGenerator<Buffer> {
  let remaining = size;
  let position = 0;
  while (remaining > 0) {
    const length = Math.min(STREAM_CHUNK_BYTES, remaining);
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    if (bytesRead === 0) {
      throw new Error("Image file changed while it was being archived");
    }
    position += bytesRead;
    remaining -= bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

export async function prepareImageStudioArchive(
  rawIds: unknown,
  resolveItem: (id: string) => ImageStudioArchiveResolvedItem | null,
): Promise<ImageStudioArchivePlan> {
  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    throw new ImageStudioError(
      400,
      "archive_empty",
      "Select at least one generated image before downloading a ZIP archive",
    );
  }
  if (rawIds.length > MAX_ARCHIVE_ITEMS) {
    throw new ImageStudioError(
      400,
      "archive_too_many",
      `A ZIP archive can contain at most ${MAX_ARCHIVE_ITEMS} images`,
    );
  }
  if (rawIds.some((id) => typeof id !== "string" || !id.trim())) {
    throw new ImageStudioError(400, "archive_invalid_ids", "Image IDs must be non-empty strings");
  }

  const ids = Array.from(new Set((rawIds as string[]).map((id) => id.trim())));
  if (ids.length !== rawIds.length) {
    throw new ImageStudioError(400, "archive_invalid_ids", "Image IDs must be unique");
  }

  const opened: Array<{
    item: ImageStudioArchiveResolvedItem;
    handle: FileHandle;
    size: number;
  }> = [];
  const missingIds: string[] = [];
  let totalBytes = 0;
  try {
    for (const id of ids) {
      const item = resolveItem(id);
      if (!item) {
        missingIds.push(id);
        continue;
      }
      let handle: FileHandle | null = null;
      try {
        handle = await fs.promises.open(item.absolutePath, "r");
        const stat = await handle.stat();
        if (!stat.isFile()) {
          await handle.close();
          missingIds.push(id);
          continue;
        }
        totalBytes += stat.size;
        if (totalBytes > MAX_ARCHIVE_BYTES) {
          await handle.close();
          throw new ImageStudioError(
            413,
            "archive_too_large",
            "The selected images exceed the 200 MiB ZIP download limit",
          );
        }
        opened.push({ item, handle, size: stat.size });
      } catch (error) {
        if (handle) await handle.close().catch(() => undefined);
        if (error instanceof ImageStudioError) throw error;
        missingIds.push(id);
      }
    }
  } catch (error) {
    await closeHandles(opened.map(({ handle }) => handle));
    throw error;
  }

  if (missingIds.length > 0) {
    await closeHandles(opened.map(({ handle }) => handle));
    throw new ImageStudioError(
      404,
      "archive_files_missing",
      `${missingIds.length} of ${ids.length} image file(s) could not be found`,
      {
        requestedCount: ids.length,
        missingIds,
        missingCount: missingIds.length,
      },
    );
  }

  const entries: ImageStudioZipInput[] = opened.map(({ item, handle, size }, index) => ({
    name: `${String(index + 1).padStart(2, "0")}-${item.filename}`,
    size,
    chunks: readHandle(handle, size),
  }));
  let layout: ReturnType<typeof planStoredZip>;
  try {
    layout = planStoredZip(entries);
  } catch (error) {
    await closeHandles(opened.map(({ handle }) => handle));
    throw error;
  }

  const batchIds = new Set(opened.map(({ item }) => item.batchId));
  const batchId = batchIds.size === 1 ? opened[0]?.item.batchId : null;
  const filename = batchId
    ? `image-studio-${batchId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 8) || "batch"}.zip`
    : `image-studio-${entries.length}-images.zip`;

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await closeHandles(opened.map(({ handle }) => handle));
  };
  async function* guardedStream(): AsyncGenerator<Buffer> {
    try {
      yield* streamStoredZip(entries);
    } finally {
      await close();
    }
  }
  return {
    filename,
    itemCount: entries.length,
    contentLength: layout.archiveLength,
    stream: guardedStream(),
    close,
  };
}
