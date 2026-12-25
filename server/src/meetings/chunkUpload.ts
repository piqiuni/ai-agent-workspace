import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { db } from "../db/core.js";
import { env } from "../env.js";
import {
  assertPathWithinRoot,
  ensureMeetingDiskDir,
  ensureMeetingsSchema,
  getMeetingInternal,
  mapUploadRow,
  meetingDiskDir,
  safeSegment,
  sanitizeAudioFilename,
  toUploadStatusPublic,
  userMeetingsDir,
} from "./store.js";
import {
  DEFAULT_MEETING_CHUNK_BYTES,
  extensionForAudioMime,
  hasValidAudioMagic,
  MAX_MEETING_AUDIO_BYTES,
  MAX_MEETING_CHUNK_BYTES,
  MeetingError,
  normalizeAudioMime,
  type MeetingDetailPublic,
  type MeetingReceivedChunk,
  type MeetingUploadSession,
  type MeetingUploadStatusPublic,
} from "./types.js";
import { getMeetingDetail } from "./store.js";

export interface ChunkUploadOptions {
  dataDir?: string;
  maxAudioBytes?: number;
}

const SHA256_HEX = /^[0-9a-f]{64}$/i;

function getUploadRow(
  userId: string,
  meetingId: string,
  uploadId: string,
): MeetingUploadSession | null {
  ensureMeetingsSchema();
  const row = db
    .prepare(
      `SELECT * FROM meeting_upload_sessions
       WHERE user_id = ? AND meeting_id = ? AND id = ?`,
    )
    .get(userId, meetingId, uploadId) as Record<string, unknown> | undefined;
  return row ? mapUploadRow(row) : null;
}

function stagingAbsDir(userId: string, session: MeetingUploadSession, dataDir: string): string {
  const userRoot = userMeetingsDir(userId, dataDir);
  return assertPathWithinRoot(userRoot, path.join(userRoot, session.stagingRelDir));
}

export function initChunkUpload(
  userId: string,
  meetingId: string,
  input: {
    filename?: unknown;
    mimeType?: unknown;
    totalBytes?: unknown;
    chunkSizeBytes?: unknown;
    expectedSha256?: unknown;
  },
  options: ChunkUploadOptions = {},
): MeetingUploadStatusPublic {
  const dataDir = options.dataDir ?? env.dataDir;
  const maxAudioBytes = options.maxAudioBytes ?? MAX_MEETING_AUDIO_BYTES;
  const meeting = getMeetingInternal(userId, meetingId);
  if (!meeting) throw new MeetingError(404, "meeting_not_found", "Meeting not found");
  if (!meeting.summary.consentAcknowledged) {
    throw new MeetingError(
      400,
      "consent_required",
      "Participant recording consent must be acknowledged before uploading audio",
    );
  }

  const mimeType = normalizeAudioMime(input.mimeType);
  if (!mimeType) {
    throw new MeetingError(
      415,
      "unsupported_audio_type",
      "Unsupported audio MIME type. Allowed: webm, ogg, mp3, m4a, mp4, aac, wav, flac",
    );
  }
  const totalBytes = Number(input.totalBytes);
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 1 || totalBytes > maxAudioBytes) {
    throw new MeetingError(
      400,
      "invalid_audio_size",
      `totalBytes must be an integer between 1 and ${maxAudioBytes}`,
    );
  }
  const rawChunkSize =
    input.chunkSizeBytes === undefined ? DEFAULT_MEETING_CHUNK_BYTES : Number(input.chunkSizeBytes);
  if (
    !Number.isSafeInteger(rawChunkSize) ||
    rawChunkSize < 1 ||
    rawChunkSize > MAX_MEETING_CHUNK_BYTES
  ) {
    throw new MeetingError(
      400,
      "invalid_chunk_size",
      `chunkSizeBytes must be an integer between 1 and ${MAX_MEETING_CHUNK_BYTES}`,
    );
  }
  const chunkSizeBytes = Math.min(rawChunkSize, totalBytes);
  const totalChunks = Math.ceil(totalBytes / chunkSizeBytes);

  let expectedSha256: string | null = null;
  if (input.expectedSha256 !== undefined && input.expectedSha256 !== null && input.expectedSha256 !== "") {
    const rawHash = String(input.expectedSha256).trim().toLowerCase();
    if (!SHA256_HEX.test(rawHash)) {
      throw new MeetingError(400, "invalid_sha256", "expectedSha256 must be a 64-character hex digest");
    }
    expectedSha256 = rawHash;
  }

  const filename = sanitizeAudioFilename(input.filename);
  const uploadId = `upl_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const diskDir = ensureMeetingDiskDir(userId, meetingId, dataDir);
  const stagingDir = path.join(diskDir, "staging", safeSegment(uploadId, "upload"));
  fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });

  const userRoot = userMeetingsDir(userId, dataDir);
  const stagingRelDir = path.relative(userRoot, stagingDir).replace(/\\/g, "/");
  const now = Date.now();

  db.prepare(
    `INSERT INTO meeting_upload_sessions
       (id, meeting_id, user_id, filename, mime_type, total_bytes, chunk_size_bytes, total_chunks,
        expected_sha256, received_chunks_json, status, staging_rel_dir, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 'active', ?, ?, ?)`,
  ).run(
    uploadId,
    meetingId,
    userId,
    filename,
    mimeType,
    totalBytes,
    chunkSizeBytes,
    totalChunks,
    expectedSha256,
    stagingRelDir,
    now,
    now,
  );
  db.prepare(
    `UPDATE meetings SET status = 'uploading', error_code = NULL, error_message = NULL, updated_at = ?
     WHERE user_id = ? AND id = ?`,
  ).run(now, userId, meetingId);

  return toUploadStatusPublic(getUploadRow(userId, meetingId, uploadId)!);
}

export function getUploadStatus(
  userId: string,
  meetingId: string,
  uploadId: string,
): MeetingUploadStatusPublic {
  const session = getUploadRow(userId, meetingId, uploadId);
  if (!session) throw new MeetingError(404, "upload_not_found", "Upload session not found");
  return toUploadStatusPublic(session);
}

function expectedBytesForChunk(session: MeetingUploadSession, index: number): number {
  const start = index * session.chunkSizeBytes;
  return Math.min(session.chunkSizeBytes, session.totalBytes - start);
}

async function streamToTempChunk(
  source: Readable | Buffer,
  partPath: string,
  maxBytes: number,
): Promise<{ bytes: number; sha256: string }> {
  const hash = crypto.createHash("sha256");
  if (Buffer.isBuffer(source)) {
    if (source.byteLength > maxBytes) {
      throw new MeetingError(413, "chunk_too_large", `Chunk exceeds expected size of ${maxBytes} bytes`);
    }
    hash.update(source);
    fs.writeFileSync(partPath, source, { mode: 0o600 });
    return { bytes: source.byteLength, sha256: hash.digest("hex") };
  }

  let bytes = 0;
  const out = fs.createWriteStream(partPath, { mode: 0o600 });
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (err: unknown): void => {
        if (settled) return;
        settled = true;
        out.destroy();
        reject(err);
      };
      source.on("data", (rawChunk: Buffer | string) => {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        bytes += chunk.byteLength;
        if (bytes > maxBytes) {
          source.pause();
          fail(new MeetingError(413, "chunk_too_large", `Chunk exceeds expected size of ${maxBytes} bytes`));
          return;
        }
        hash.update(chunk);
        if (!out.write(chunk)) {
          source.pause();
          out.once("drain", () => source.resume());
        }
      });
      source.once("end", () => {
        if (settled) return;
        out.end(() => {
          settled = true;
          resolve();
        });
      });
      source.once("error", fail);
      out.once("error", fail);
    });
    return { bytes, sha256: hash.digest("hex") };
  } catch (error) {
    try {
      fs.unlinkSync(partPath);
    } catch {
      /* ignore cleanup */
    }
    throw error;
  }
}

export async function writeUploadChunk(
  userId: string,
  meetingId: string,
  uploadId: string,
  rawIndex: string | number,
  source: Readable | Buffer,
  options: ChunkUploadOptions & { expectedChunkSha256?: string | null } = {},
): Promise<MeetingUploadStatusPublic> {
  const dataDir = options.dataDir ?? env.dataDir;
  const session = getUploadRow(userId, meetingId, uploadId);
  if (!session) throw new MeetingError(404, "upload_not_found", "Upload session not found");
  if (session.status !== "active") {
    throw new MeetingError(409, "upload_not_active", `Upload session is ${session.status}`);
  }
  const index = typeof rawIndex === "number" ? rawIndex : Number(rawIndex);
  if (!Number.isSafeInteger(index) || index < 0 || index >= session.totalChunks) {
    throw new MeetingError(
      400,
      "invalid_chunk_index",
      `Chunk index must be between 0 and ${session.totalChunks - 1}`,
    );
  }
  const expectedShaRaw = options.expectedChunkSha256?.trim().toLowerCase() ?? "";
  if (expectedShaRaw && !SHA256_HEX.test(expectedShaRaw)) {
    throw new MeetingError(400, "invalid_chunk_sha256", "X-Chunk-Sha256 must be a 64-character hex digest");
  }

  const stagingDir = stagingAbsDir(userId, session, dataDir);
  fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  const expectedBytes = expectedBytesForChunk(session, index);
  const partPath = assertPathWithinRoot(stagingDir, path.join(stagingDir, `chunk-${index}.part`));
  const finalPath = assertPathWithinRoot(stagingDir, path.join(stagingDir, `chunk-${index}.bin`));

  const { bytes, sha256 } = await streamToTempChunk(source, partPath, expectedBytes);
  if (bytes !== expectedBytes) {
    try { fs.unlinkSync(partPath); } catch { /* ignore */ }
    throw new MeetingError(
      400,
      "chunk_size_mismatch",
      `Chunk ${index} expected ${expectedBytes} bytes, received ${bytes}`,
    );
  }
  if (expectedShaRaw && sha256 !== expectedShaRaw) {
    try { fs.unlinkSync(partPath); } catch { /* ignore */ }
    throw new MeetingError(
      400,
      "chunk_sha256_mismatch",
      `Chunk ${index} SHA-256 verification failed`,
    );
  }
  fs.renameSync(partPath, finalPath);

  const now = Date.now();
  const nextChunks: MeetingReceivedChunk[] = [
    ...session.receivedChunks.filter((c) => c.index !== index),
    { index, bytes, sha256, receivedAt: now },
  ].sort((a, b) => a.index - b.index);

  db.prepare(
    `UPDATE meeting_upload_sessions SET received_chunks_json = ?, updated_at = ? WHERE user_id = ? AND id = ?`,
  ).run(JSON.stringify(nextChunks), now, userId, uploadId);

  return toUploadStatusPublic({ ...session, receivedChunks: nextChunks, updatedAt: now });
}

export async function completeChunkUpload(
  userId: string,
  meetingId: string,
  uploadId: string,
  options: ChunkUploadOptions = {},
): Promise<MeetingDetailPublic> {
  const dataDir = options.dataDir ?? env.dataDir;
  const session = getUploadRow(userId, meetingId, uploadId);
  if (!session) throw new MeetingError(404, "upload_not_found", "Upload session not found");
  if (session.status !== "active") {
    throw new MeetingError(409, "upload_not_active", `Upload session is ${session.status}`);
  }

  const receivedMap = new Map(session.receivedChunks.map((c) => [c.index, c]));
  const missing: number[] = [];
  for (let i = 0; i < session.totalChunks; i += 1) {
    if (!receivedMap.has(i)) missing.push(i);
  }
  if (missing.length > 0) {
    throw new MeetingError(409, "chunks_incomplete", "Upload is missing chunks", {
      missingChunks: missing.slice(0, 50),
    });
  }

  const stagingDir = stagingAbsDir(userId, session, dataDir);
  const diskDir = ensureMeetingDiskDir(userId, meetingId, dataDir);
  const ext = extensionForAudioMime(session.mimeType);
  const assembledTmp = assertPathWithinRoot(diskDir, path.join(diskDir, `audio.${ext}.tmp`));
  const assembledFinal = assertPathWithinRoot(diskDir, path.join(diskDir, `audio.${ext}`));

  const hash = crypto.createHash("sha256");
  let totalWritten = 0;
  let headBytes = Buffer.alloc(0);

  const out = fs.createWriteStream(assembledTmp, { mode: 0o600 });
  try {
    for (let i = 0; i < session.totalChunks; i += 1) {
      const chunkPath = assertPathWithinRoot(stagingDir, path.join(stagingDir, `chunk-${i}.bin`));
      if (!fs.existsSync(chunkPath)) {
        throw new MeetingError(409, "chunks_incomplete", `Chunk ${i} file is missing from staging`);
      }
      await new Promise<void>((resolve, reject) => {
        const input = fs.createReadStream(chunkPath);
        input.on("data", (raw: Buffer | string) => {
          const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
          totalWritten += buf.byteLength;
          hash.update(buf);
          if (headBytes.byteLength < 64) {
            const need = 64 - headBytes.byteLength;
            headBytes = Buffer.concat([headBytes, buf.subarray(0, need)]);
          }
          if (!out.write(buf)) {
            input.pause();
            out.once("drain", () => input.resume());
          }
        });
        input.once("end", resolve);
        input.once("error", reject);
      });
    }
    await new Promise<void>((resolve, reject) => {
      out.once("error", reject);
      out.end(resolve);
    });
  } catch (error) {
    out.destroy();
    try { fs.unlinkSync(assembledTmp); } catch { /* ignore */ }
    throw error;
  }

  const finalSha256 = hash.digest("hex");
  if (totalWritten !== session.totalBytes) {
    try { fs.unlinkSync(assembledTmp); } catch { /* ignore */ }
    throw new MeetingError(400, "audio_size_mismatch", "Assembled audio size does not match declared totalBytes");
  }
  if (session.expectedSha256 && finalSha256 !== session.expectedSha256) {
    try { fs.unlinkSync(assembledTmp); } catch { /* ignore */ }
    throw new MeetingError(400, "audio_sha256_mismatch", "Full-file SHA-256 verification failed");
  }
  if (!hasValidAudioMagic(headBytes)) {
    try { fs.unlinkSync(assembledTmp); } catch { /* ignore */ }
    throw new MeetingError(
      415,
      "invalid_audio_magic",
      "Uploaded file content does not match a supported audio container signature",
    );
  }

  const existing = getMeetingInternal(userId, meetingId);
  const userRoot = userMeetingsDir(userId, dataDir);
  if (existing?.audioRelPath) {
    const oldPath = assertPathWithinRoot(userRoot, path.join(userRoot, existing.audioRelPath));
    if (oldPath !== assembledFinal && fs.existsSync(oldPath)) {
      try { fs.unlinkSync(oldPath); } catch { /* ignore */ }
    }
  }
  fs.renameSync(assembledTmp, assembledFinal);

  const relPath = path.relative(userRoot, assembledFinal).replace(/\\/g, "/");
  const now = Date.now();
  db.prepare(
    `UPDATE meetings
     SET status = 'ready',
         mime_type = ?,
         filename = ?,
         audio_rel_path = ?,
         audio_bytes = ?,
         audio_sha256 = ?,
         error_code = NULL,
         error_message = NULL,
         updated_at = ?
     WHERE user_id = ? AND id = ?`,
  ).run(session.mimeType, session.filename, relPath, totalWritten, finalSha256, now, userId, meetingId);
  db.prepare(
    `UPDATE meeting_upload_sessions SET status = 'completed', updated_at = ? WHERE user_id = ? AND id = ?`,
  ).run(now, userId, uploadId);

  try {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    const stagingParent = path.join(meetingDiskDir(userId, meetingId, dataDir), "staging");
    if (fs.existsSync(stagingParent) && fs.readdirSync(stagingParent).length === 0) {
      fs.rmdirSync(stagingParent);
    }
  } catch {
    /* best-effort staging cleanup */
  }

  return getMeetingDetail(userId, meetingId)!;
}

export function abortChunkUpload(
  userId: string,
  meetingId: string,
  uploadId: string,
  options: ChunkUploadOptions = {},
): { ok: true; uploadId: string } {
  const dataDir = options.dataDir ?? env.dataDir;
  const session = getUploadRow(userId, meetingId, uploadId);
  if (!session) throw new MeetingError(404, "upload_not_found", "Upload session not found");
  const stagingDir = stagingAbsDir(userId, session, dataDir);
  if (fs.existsSync(stagingDir)) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
  const now = Date.now();
  db.prepare(
    `UPDATE meeting_upload_sessions SET status = 'aborted', updated_at = ? WHERE user_id = ? AND id = ?`,
  ).run(now, userId, uploadId);
  const meeting = getMeetingInternal(userId, meetingId);
  if (meeting && meeting.summary.status === "uploading") {
    db.prepare(
      `UPDATE meetings SET status = ?, updated_at = ? WHERE user_id = ? AND id = ?`,
    ).run(meeting.audioRelPath ? "ready" : "draft", now, userId, meetingId);
  }
  return { ok: true, uploadId };
}
