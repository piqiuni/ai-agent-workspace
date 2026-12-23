import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { BinaryTransferFrame, ProtocolError } from "@sovrel/mobile-contracts";
import { ensureMediaRef, type HostRow } from "../../db.js";
import { env } from "../../env.js";
import { runRemoteInput } from "../../rpc/host-connection.js";
import type { MobileAuthContext } from "../protocol/types.js";

export const MOBILE_UPLOAD_CHUNK_BYTES = 60 * 1024;
export const MOBILE_UPLOAD_TTL_MS = 15 * 60_000;
export const MOBILE_UPLOAD_DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
export const MOBILE_UPLOAD_HARD_MAX_BYTES = 64 * 1024 * 1024;
export const MOBILE_UPLOAD_MAX_FILES = 6;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const ALLOWED_IMAGE_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);
const UPLOAD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

export interface AttachmentUploadBinding {
  readonly auth: MobileAuthContext;
  readonly connectionId: string;
  readonly connectionEpoch: string;
}

export interface AttachmentUploadTicket {
  readonly uploadId: string;
  readonly userId: string;
  readonly deviceId: string;
  readonly connectionId: string;
  readonly connectionEpoch: string;
  readonly operationId: string;
  readonly sessionId: string;
  readonly hostId: string;
  readonly workspaceId: string;
  readonly host: HostRow;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly maxBytes: number;
  readonly chunkSize: number;
  readonly expiresAt: number;
  readonly partPath: string;
}

export type AttachmentUploadPublicState =
  | "open"
  | "completing"
  | "complete"
  | "canceled"
  | "failed"
  | "outcome_unknown";

export interface AttachmentUploadStatus {
  readonly uploadId: string;
  readonly state: AttachmentUploadPublicState;
  readonly chunkSize: number;
  readonly expiresAt: number;
  readonly maxBytes: number;
  readonly totalBytes: number;
  readonly committedBytes: number;
  readonly ranges: readonly { readonly offset: number; readonly length: number }[];
  readonly attachmentId: string | null;
}

export interface AttachmentUploadCompleteResult {
  readonly state: "completed" | "rejected" | "outcome_unknown";
  readonly attachmentId: string | null;
  readonly error: ProtocolError | null;
}

export type AttachmentUploadErrorCode =
  | "invalid_params"
  | "not_found"
  | "conflict"
  | "message_too_large"
  | "authorization_revoked"
  | "internal_error";

export class AttachmentUploadError extends Error {
  readonly code: AttachmentUploadErrorCode;

  constructor(code: AttachmentUploadErrorCode, message: string = code) {
    super(message);
    this.name = "AttachmentUploadError";
    this.code = code;
  }
}

interface ChunkRecord {
  readonly length: number;
  readonly sha256: string;
}

interface StoredUpload extends AttachmentUploadTicket {
  state: AttachmentUploadPublicState;
  committedBytes: number;
  readonly chunks: Map<number, ChunkRecord>;
  attachmentId: string | null;
  finalSha256: string | null;
  finalBytes: number | null;
  lastAccessAt: number;
}

type RemoteWriter = (
  host: HostRow,
  remoteName: string,
  data: Buffer,
) => { readonly ok: boolean; readonly stdout: string };

export interface AttachmentUploadStoreOptions {
  readonly stagingRoot?: string;
  readonly uploadsRoot?: string;
  readonly now?: () => number;
  readonly randomUUID?: () => string;
  readonly maxBytes?: number;
  readonly authorize?: (
    auth: MobileAuthContext,
    ticket: Pick<
      AttachmentUploadTicket,
      "sessionId" | "hostId" | "workspaceId"
    >,
  ) => boolean | Promise<boolean>;
  readonly registerMediaRef?: typeof ensureMediaRef;
  readonly remoteWriter?: RemoteWriter;
}

export class MobileAttachmentUploadStore {
  private readonly uploads = new Map<string, StoredUpload>();
  private readonly stagingRoot: string;
  private readonly uploadsRoot: string;
  private readonly now: () => number;
  private readonly randomUUID: () => string;
  private readonly maxBytes: number;
  private readonly authorize?: AttachmentUploadStoreOptions["authorize"];
  private readonly registerMediaRef: typeof ensureMediaRef;
  private readonly remoteWriter: RemoteWriter;
  private readonly cleanupTimer: NodeJS.Timeout;

  constructor(options: AttachmentUploadStoreOptions = {}) {
    this.stagingRoot = path.resolve(
      options.stagingRoot ?? path.join(env.dataDir, "mobile-uploads"),
    );
    this.uploadsRoot = path.resolve(
      options.uploadsRoot ?? path.join(env.dataDir, "uploads"),
    );
    this.now = options.now ?? Date.now;
    this.randomUUID = options.randomUUID ?? crypto.randomUUID;
    this.maxBytes = clampMaxBytes(
      options.maxBytes ?? MOBILE_UPLOAD_HARD_MAX_BYTES,
    );
    this.authorize = options.authorize;
    this.registerMediaRef = options.registerMediaRef ?? ensureMediaRef;
    this.remoteWriter = options.remoteWriter ?? defaultRemoteWriter;
    this.cleanupTimer = setInterval(() => this.prune(), 60_000);
    this.cleanupTimer.unref?.();
  }

  dispose(): void {
    clearInterval(this.cleanupTimer);
    for (const upload of this.uploads.values()) removeFile(upload.partPath);
    this.uploads.clear();
  }

  begin(input: {
    readonly binding: AttachmentUploadBinding;
    readonly operationId: string;
    readonly sessionId: string;
    readonly host: HostRow;
    readonly workspaceId: string;
    readonly kind: "image";
    readonly name: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
    readonly maxBytes: number;
  }): AttachmentUploadTicket {
    this.prune();
    this.sweepStaleParts();
    fs.mkdirSync(this.stagingRoot, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.uploadsRoot, { recursive: true, mode: 0o700 });
    const limit = clampMaxBytes(Math.min(input.maxBytes, this.maxBytes));
    if (
      !Number.isSafeInteger(input.sizeBytes) ||
      input.sizeBytes < 1 ||
      input.sizeBytes > limit
    ) {
      throw new AttachmentUploadError("invalid_params", "invalid_attachment_size");
    }
    const mimeType = input.mimeType.trim().toLowerCase();
    if (!ALLOWED_IMAGE_MIME.has(mimeType)) {
      throw new AttachmentUploadError("invalid_params", "invalid_attachment_mime");
    }
    const name = safeFileName(input.name);
    if (!name) {
      throw new AttachmentUploadError("invalid_params", "invalid_attachment_name");
    }
    if (input.host.config.kind !== "local" && input.host.config.kind !== "ssh") {
      throw new AttachmentUploadError("invalid_params", "attachment_host_unsupported");
    }

    let uploadId = "";
    let partPath = "";
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const candidate = this.randomUUID();
      if (!UUID_PATTERN.test(candidate)) {
        throw new AttachmentUploadError("internal_error", "invalid_upload_uuid");
      }
      const candidatePath = this.partPathFor(candidate);
      try {
        const fd = fs.openSync(candidatePath, "wx", 0o600);
        fs.closeSync(fd);
        uploadId = candidate;
        partPath = candidatePath;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    if (!uploadId || !partPath) {
      throw new AttachmentUploadError("internal_error", "upload_id_collision");
    }
    const now = this.now();
    const ticket: StoredUpload = {
      uploadId,
      userId: input.binding.auth.userId,
      deviceId: input.binding.auth.deviceId,
      connectionId: input.binding.connectionId,
      connectionEpoch: input.binding.connectionEpoch,
      operationId: input.operationId,
      sessionId: input.sessionId,
      hostId: input.host.id,
      workspaceId: input.workspaceId,
      host: input.host,
      name,
      mimeType,
      sizeBytes: input.sizeBytes,
      maxBytes: limit,
      chunkSize: MOBILE_UPLOAD_CHUNK_BYTES,
      expiresAt: now + MOBILE_UPLOAD_TTL_MS,
      partPath,
      state: "open",
      committedBytes: 0,
      chunks: new Map(),
      attachmentId: null,
      finalSha256: null,
      finalBytes: null,
      lastAccessAt: now,
    };
    this.uploads.set(uploadId, ticket);
    return ticket;
  }

  async status(
    uploadId: string,
    binding: AttachmentUploadBinding,
  ): Promise<AttachmentUploadStatus> {
    this.prune();
    const ticket = this.requireBound(uploadId, binding);
    ticket.lastAccessAt = this.now();
    await this.ensureAuthorized(ticket, binding.auth);
    return publicStatus(ticket);
  }

  async receiveChunk(
    frame: BinaryTransferFrame,
    binding: AttachmentUploadBinding,
  ): Promise<void> {
    this.prune();
    if (frame.kind !== "upload") {
      throw new AttachmentUploadError("invalid_params", "binary_kind_not_upload");
    }
    if (!UUID_PATTERN.test(frame.transferId)) {
      throw new AttachmentUploadError("invalid_params", "invalid_upload_id");
    }
    const ticket = this.requireBound(frame.transferId, binding);
    await this.ensureAuthorized(ticket, binding.auth);
    if (ticket.state !== "open") {
      throw new AttachmentUploadError(
        ticket.state === "complete" ? "conflict" : "not_found",
        "upload_not_open",
      );
    }
    if (
      frame.payload.byteLength < 1 ||
      frame.payload.byteLength > ticket.chunkSize
    ) {
      this.failTicket(ticket);
      throw new AttachmentUploadError(
        frame.payload.byteLength > ticket.chunkSize
          ? "message_too_large"
          : "invalid_params",
        "invalid_chunk_size",
      );
    }
    const digest = Buffer.from(
      crypto.createHash("sha256").update(frame.payload).digest(),
    );
    const declared = Buffer.from(frame.sha256);
    if (declared.byteLength !== 32 || !crypto.timingSafeEqual(digest, declared)) {
      this.failTicket(ticket);
      throw new AttachmentUploadError("invalid_params", "chunk_digest_mismatch");
    }
    const digestHex = digest.toString("hex");
    const previous = ticket.chunks.get(frame.offset);
    if (previous) {
      if (
        previous.length === frame.payload.byteLength &&
        previous.sha256 === digestHex
      ) {
        ticket.lastAccessAt = this.now();
        return;
      }
      this.failTicket(ticket);
      throw new AttachmentUploadError("conflict", "chunk_offset_conflict");
    }
    if (frame.offset !== ticket.committedBytes) {
      this.failTicket(ticket);
      throw new AttachmentUploadError("conflict", "chunk_out_of_order");
    }
    if (frame.offset + frame.payload.byteLength > ticket.sizeBytes) {
      this.failTicket(ticket);
      throw new AttachmentUploadError("message_too_large", "upload_size_exceeded");
    }
    const fd = fs.openSync(ticket.partPath, "r+", 0o600);
    try {
      const written = fs.writeSync(
        fd,
        frame.payload,
        0,
        frame.payload.byteLength,
        frame.offset,
      );
      if (written !== frame.payload.byteLength) {
        throw new AttachmentUploadError("internal_error", "short_chunk_write");
      }
    } catch (error) {
      this.failTicket(ticket);
      if (error instanceof AttachmentUploadError) throw error;
      throw new AttachmentUploadError("internal_error", "chunk_write_failed");
    } finally {
      fs.closeSync(fd);
    }
    ticket.committedBytes = frame.offset + frame.payload.byteLength;
    ticket.chunks.set(frame.offset, {
      length: frame.payload.byteLength,
      sha256: digestHex,
    });
    ticket.lastAccessAt = this.now();
  }

  async complete(input: {
    readonly uploadId: string;
    readonly binding: AttachmentUploadBinding;
    readonly operationId: string;
    readonly totalBytes: number;
    readonly sha256: string;
  }): Promise<AttachmentUploadCompleteResult> {
    this.prune();
    const ticket = this.requireBound(input.uploadId, input.binding);
    await this.ensureAuthorized(ticket, input.binding.auth);
    const expectedHash = input.sha256.toLowerCase();
    if (!SHA256_PATTERN.test(expectedHash)) {
      throw new AttachmentUploadError("invalid_params", "invalid_total_sha256");
    }
    if (ticket.state === "complete") {
      if (
        ticket.attachmentId &&
        ticket.finalBytes === input.totalBytes &&
        ticket.finalSha256 === expectedHash
      ) {
        return { state: "completed", attachmentId: ticket.attachmentId, error: null };
      }
      throw new AttachmentUploadError("conflict", "upload_already_completed");
    }
    if (ticket.state !== "open" || ticket.committedBytes !== input.totalBytes) {
      throw new AttachmentUploadError("conflict", "upload_incomplete");
    }
    if (
      input.totalBytes !== ticket.sizeBytes ||
      ticket.committedBytes !== ticket.sizeBytes
    ) {
      throw new AttachmentUploadError("invalid_params", "upload_size_mismatch");
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(ticket.partPath);
    } catch {
      this.failTicket(ticket);
      throw new AttachmentUploadError("not_found", "upload_file_missing");
    }
    if (!stat.isFile() || stat.size !== input.totalBytes) {
      this.failTicket(ticket);
      throw new AttachmentUploadError("conflict", "upload_file_size_mismatch");
    }
    const actualHash = await sha256File(ticket.partPath);
    if (actualHash !== expectedHash) {
      this.failTicket(ticket);
      throw new AttachmentUploadError("conflict", "upload_total_digest_mismatch");
    }

    ticket.state = "completing";
    ticket.lastAccessAt = this.now();
    try {
      const materialized = this.materialize(ticket);
      ticket.attachmentId = materialized.attachmentId;
      ticket.finalSha256 = expectedHash;
      ticket.finalBytes = input.totalBytes;
      ticket.state = "complete";
      ticket.lastAccessAt = this.now();
      removeFile(ticket.partPath);
      return { state: "completed", attachmentId: materialized.attachmentId, error: null };
    } catch {
      ticket.state = "outcome_unknown";
      ticket.lastAccessAt = this.now();
      return {
        state: "outcome_unknown",
        attachmentId: null,
        error: protocolError(
          "operation_outcome_unknown",
          "mobile.error.operation_outcome_unknown",
          "Attachment finalization could not be proven",
        ),
      };
    }
  }

  async cancel(
    uploadId: string,
    binding: AttachmentUploadBinding,
  ): Promise<AttachmentUploadStatus> {
    this.prune();
    const ticket = this.requireBound(uploadId, binding);
    await this.ensureAuthorized(ticket, binding.auth);
    if (ticket.state === "complete") {
      throw new AttachmentUploadError("conflict", "upload_already_completed");
    }
    if (ticket.state !== "canceled") {
      ticket.state = "canceled";
      ticket.lastAccessAt = this.now();
      removeFile(ticket.partPath);
    }
    return publicStatus(ticket);
  }

  private materialize(ticket: StoredUpload): { readonly attachmentId: string } {
    let hostPath: string;
    if (ticket.host.config.kind === "local") {
      const finalName = `${ticket.uploadId.slice(0, 8)}-${ticket.name}`;
      hostPath = path.resolve(this.uploadsRoot, finalName);
      if (!isWithin(this.uploadsRoot, hostPath)) {
        throw new Error("upload path escaped root");
      }
      try {
        fs.renameSync(ticket.partPath, hostPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
        fs.copyFileSync(ticket.partPath, hostPath);
        fs.chmodSync(hostPath, 0o600);
      }
    } else if (ticket.host.config.kind === "ssh") {
      const data = fs.readFileSync(ticket.partPath);
      if (data.byteLength !== ticket.sizeBytes || data.byteLength > this.maxBytes) {
        throw new Error("bounded remote upload read failed");
      }
      const remoteName = `${ticket.uploadId.slice(0, 8)}-${ticket.name}`;
      const written = this.remoteWriter(ticket.host, remoteName, data);
      if (!written.ok || !path.posix.isAbsolute(written.stdout.trim())) {
        throw new Error("remote upload failed");
      }
      hostPath = written.stdout.trim();
    } else {
      throw new Error("unsupported upload host");
    }
    const ref = this.registerMediaRef({
      userId: ticket.userId,
      hostId: ticket.hostId,
      scope: "upload",
      path: hostPath,
      kind: "image",
      mime: ticket.mimeType,
      name: ticket.name,
      size: ticket.sizeBytes,
    });
    return { attachmentId: ref.token };
  }

  peekBinding(uploadId: string, binding: AttachmentUploadBinding) {
    this.prune();
    const ticket = this.requireBound(uploadId, binding);
    return {
      sessionId: ticket.sessionId,
      hostId: ticket.hostId,
      workspaceId: ticket.workspaceId,
    } as const;
  }

  private requireBound(
    uploadId: string,
    binding: AttachmentUploadBinding,
  ): StoredUpload {
    if (!UUID_PATTERN.test(uploadId)) {
      throw new AttachmentUploadError("invalid_params", "invalid_upload_id");
    }
    const ticket = this.uploads.get(uploadId);
    if (!ticket) throw new AttachmentUploadError("not_found", "upload_not_found");
    if (
      ticket.userId !== binding.auth.userId ||
      ticket.deviceId !== binding.auth.deviceId ||
      ticket.connectionId !== binding.connectionId ||
      ticket.connectionEpoch !== binding.connectionEpoch
    ) {
      throw new AttachmentUploadError("not_found", "upload_binding_mismatch");
    }
    return ticket;
  }

  private async ensureAuthorized(
    ticket: StoredUpload,
    auth: MobileAuthContext,
  ): Promise<void> {
    if (!this.authorize) return;
    let allowed = false;
    try {
      allowed = await this.authorize(auth, ticket);
    } catch {
      allowed = false;
    }
    if (!allowed) {
      this.failTicket(ticket);
      throw new AttachmentUploadError("authorization_revoked", "upload_authorization_revoked");
    }
  }

  private failTicket(ticket: StoredUpload): void {
    ticket.state = "failed";
    ticket.lastAccessAt = this.now();
    removeFile(ticket.partPath);
  }

  private partPathFor(uploadId: string): string {
    if (!UUID_PATTERN.test(uploadId)) {
      throw new AttachmentUploadError("internal_error", "invalid_upload_uuid");
    }
    const resolved = path.resolve(this.stagingRoot, `${uploadId}.part`);
    if (!isWithin(this.stagingRoot, resolved)) {
      throw new AttachmentUploadError("internal_error", "upload_path_invalid");
    }
    return resolved;
  }

  private prune(): void {
    const now = this.now();
    for (const [uploadId, ticket] of this.uploads) {
      if (ticket.expiresAt > now) continue;
      removeFile(ticket.partPath);
      this.uploads.delete(uploadId);
    }
  }

  private sweepStaleParts(): void {
    let names: string[];
    try {
      names = fs.readdirSync(this.stagingRoot);
    } catch {
      return;
    }
    const cutoff = this.now() - MOBILE_UPLOAD_TTL_MS;
    for (const name of names.slice(0, 1024)) {
      if (!name.endsWith(".part")) continue;
      const candidate = path.join(this.stagingRoot, name);
      try {
        if (fs.statSync(candidate).mtimeMs <= cutoff) removeFile(candidate);
      } catch {
        // A concurrent cleanup may already have removed the file.
      }
    }
  }
}

function publicStatus(ticket: StoredUpload): AttachmentUploadStatus {
  return Object.freeze({
    uploadId: ticket.uploadId,
    state: ticket.state,
    chunkSize: ticket.chunkSize,
    expiresAt: ticket.expiresAt,
    maxBytes: ticket.maxBytes,
    totalBytes: ticket.sizeBytes,
    committedBytes: ticket.committedBytes,
    ranges:
      ticket.committedBytes > 0
        ? Object.freeze([
            Object.freeze({ offset: 0, length: ticket.committedBytes }),
          ])
        : Object.freeze([]),
    attachmentId: ticket.attachmentId,
  });
}

function protocolError(
  code: ProtocolError["code"],
  messageKey: string,
  detail?: string,
): ProtocolError {
  return {
    code,
    messageKey,
    ...(detail ? { detail } : {}),
    safeToRetrySameOperation: false,
  };
}

function defaultRemoteWriter(
  host: HostRow,
  remoteName: string,
  data: Buffer,
): { readonly ok: boolean; readonly stdout: string } {
  const pathArg = `$HOME/.codex-hub-uploads/${remoteName}`;
  const script =
    `mkdir -p "$HOME/.codex-hub-uploads" && cat > "${pathArg}" ` +
    `&& chmod 600 "${pathArg}" && printf '%s' "${pathArg}"`;
  const result = runRemoteInput(host.config, ["sh", "-c", script], data);
  return { ok: result.ok, stdout: result.stdout };
}

function safeFileName(value: string): string | null {
  const cleaned = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(-80);
  if (!cleaned || cleaned === "." || cleaned === "..") return null;
  return cleaned;
}

function clampMaxBytes(value: number): number {
  if (!Number.isFinite(value)) return MOBILE_UPLOAD_DEFAULT_MAX_BYTES;
  return Math.min(
    MOBILE_UPLOAD_HARD_MAX_BYTES,
    Math.max(1, Math.trunc(value)),
  );
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

function removeFile(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Cleanup is best effort; expired records remain unreachable.
  }
}

async function sha256File(filePath: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  const stream = fs.createReadStream(filePath, {
    highWaterMark: 64 * 1024,
  });
  for await (const chunk of stream) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

export function isValidUploadId(value: unknown): value is string {
  return typeof value === "string" && UPLOAD_ID_PATTERN.test(value);
}
