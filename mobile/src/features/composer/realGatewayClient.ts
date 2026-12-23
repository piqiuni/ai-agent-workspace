import {
  encodeBinaryTransferFrame,
  validateOperationLookup,
  validateOperationReceipt,
  type OperationReceipt,
} from '@sovrel/mobile-contracts';

import { createMobileOperationId, isMobileOperationId } from '../../shared/mobileOperationIds';
import { composerSha256, ComposerSha256 } from './composerSha256';
import { validateComposerSnapshot } from './composerValidation';
import { isMediaRefToken } from './mediaRefToken';
import {
  ComposerGatewayError,
  type ComposerAttachmentReceipt,
  type ComposerAttachmentSource,
  type ComposerCancelInput,
  type ComposerCancelReceipt,
  type ComposerGatewayClient,
  type ComposerInterruptInput,
  type ComposerOperationReceipt,
  type ComposerPlatformAdapter,
  type ComposerSendInput,
  type ComposerTranscribeInput,
  type ComposerTranscriptionResult,
  type ComposerUploadInput,
} from './types';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,159}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_BINARY_PAYLOAD = 512 * 1024;
const DETERMINISTIC_PROTOCOL_ERRORS = new Set([
  'invalid_params',
  'unsupported_capability',
  'provider_unsupported',
  'forbidden',
  'not_found',
  'conflict',
  'busy',
  'message_too_large',
]);

export interface RealComposerTransport {
  request(
    method: string,
    params: Readonly<Record<string, unknown>>,
    options?: { readonly operationId?: string },
  ): Promise<unknown>;
  sendBinary?(payload: Uint8Array): Promise<void>;
}

export interface RealComposerGatewayClientOptions {
  readonly sessionId: string;
  readonly platform: ComposerPlatformAdapter;
  readonly createOperationId?: () => string;
}

interface UploadStatus {
  readonly uploadId: string;
  readonly state: 'open' | 'completing' | 'complete' | 'canceled' | 'failed' | 'outcome_unknown';
  readonly chunkSize: number;
  readonly expiresAt: number;
  readonly maxBytes: number;
  readonly totalBytes: number;
  readonly committedBytes: number;
  readonly attachmentId: string | null;
}

export function createRealComposerGatewayClient(
  transport: RealComposerTransport,
  options: RealComposerGatewayClientOptions,
): ComposerGatewayClient {
  if (!SAFE_ID.test(options.sessionId)) {
    throw new TypeError('invalid_real_composer_session_id');
  }
  const allocateOperationId =
    options.createOperationId ?? createMobileOperationId;
  const allocated = new Set<string>();

  const nextOperationId = (): string => {
    const value = allocateOperationId();
    if (!isMobileOperationId(value) || allocated.has(value)) {
      throw new ComposerGatewayError({ code: 'operation_id_unavailable' });
    }
    allocated.add(value);
    return value;
  };

  const requestOperation = async (
    method: string,
    params: Readonly<Record<string, unknown>>,
    operationId: string,
  ): Promise<OperationReceipt> => {
    let raw: unknown;
    try {
      raw = await transport.request(method, params, { operationId });
    } catch (error) {
      const deterministic = deterministicProtocolCode(error);
      if (deterministic) {
        throw new ComposerGatewayError({
          code: deterministic,
          outcomeUnknown: false,
          operationId,
        });
      }
      throw new ComposerGatewayError({
        code: 'operation_outcome_unknown',
        outcomeUnknown: true,
        operationId,
      });
    }
    const validation = validateOperationReceipt(raw);
    const parsed = validation.ok ? validation.value : null;
    if (!parsed || parsed.operationId !== operationId) {
      throw new ComposerGatewayError({
        code: 'operation_receipt_invalid',
        outcomeUnknown: true,
        operationId,
      });
    }
    return parsed;
  };

  const mapOperationReceipt = (
    receipt: OperationReceipt,
    operationId: string,
  ): ComposerOperationReceipt => {
    if (receipt.operationId !== operationId) {
      throw new ComposerGatewayError({
        code: 'operation_receipt_invalid',
        outcomeUnknown: true,
        operationId,
      });
    }
    if (receipt.state === 'in_progress') {
      return {
        operationId,
        state: 'outcome_unknown',
        errorCode: 'operation_in_progress',
        safeToResendSameOperationId: false,
        ...(receipt.resultRef ? { resultRef: receipt.resultRef } : {}),
      };
    }
    if (receipt.state === 'accepted' || receipt.state === 'completed') {
      return {
        operationId,
        state: receipt.state,
        errorCode: null,
        safeToResendSameOperationId: false,
        ...(receipt.resultRef ? { resultRef: receipt.resultRef } : {}),
      };
    }
    return {
      operationId,
      state: receipt.state,
      errorCode:
        receipt.error?.code === 'conflict' &&
        receipt.error.messageKey === 'mobile.error.session_busy'
          ? 'session_busy'
          : receipt.error?.code ?? 'operation_outcome_unknown',
      safeToResendSameOperationId: false,
      ...(receipt.resultRef ? { resultRef: receipt.resultRef } : {}),
    };
  };

  const sendOrInterrupt = async (
    method: 'sessions.send' | 'sessions.interrupt',
    params: Readonly<Record<string, unknown>>,
    operationId: string,
  ): Promise<ComposerOperationReceipt> => {
    let raw: unknown;
    try {
      raw = await transport.request(method, params, { operationId });
    } catch (error) {
      const deterministic = deterministicProtocolCode(error);
      if (deterministic) {
        return {
          operationId,
          state: 'rejected',
          errorCode: deterministic,
          safeToResendSameOperationId: false,
        };
      }
      throw new ComposerGatewayError({
        code: 'operation_outcome_unknown',
        outcomeUnknown: true,
        operationId,
      });
    }
    const validation = validateOperationReceipt(raw);
    const parsed = validation.ok ? validation.value : null;
    if (!parsed || parsed.operationId !== operationId) {
      throw new ComposerGatewayError({
        code: 'operation_receipt_invalid',
        outcomeUnknown: true,
        operationId,
      });
    }
    return mapOperationReceipt(parsed, operationId);
  };

  const readUploadStatus = async (uploadId: string): Promise<UploadStatus> => {
    let raw: unknown;
    try {
      raw = await transport.request('attachments.upload.status', { uploadId });
    } catch {
      throw new ComposerGatewayError({ code: 'attachment_upload_failed' });
    }
    const status = validateUploadStatus(raw, uploadId);
    if (!status) {
      throw new ComposerGatewayError({
        code: 'operation_receipt_invalid',
        outcomeUnknown: true,
      });
    }
    return status;
  };

  const cancelBestEffort = (uploadId: string): void => {
    let operationId: string;
    try {
      operationId = nextOperationId();
    } catch {
      return;
    }
    void transport
      .request(
        'attachments.upload.cancel',
        { uploadId },
        { operationId },
      )
      .catch(() => {});
  };

  return {
    async loadSnapshot(sessionId) {
      if (sessionId !== options.sessionId) {
        throw new ComposerGatewayError({ code: 'snapshot_invalid' });
      }
      const raw = await transport.request('sessions.input.snapshot', { sessionId });
      const snapshot = validateComposerSnapshot(raw);
      if (!snapshot || snapshot.sessionId !== sessionId) {
        throw new ComposerGatewayError({ code: 'snapshot_invalid' });
      }
      return snapshot;
    },

    async send(input: ComposerSendInput) {
      return sendOrInterrupt(
        'sessions.send',
        {
          sessionId: input.sessionId,
          text: input.text,
          attachmentIds: [...input.attachmentIds],
          ...(input.modelId ? { modelId: input.modelId } : {}),
          ...(input.permissionId ? { permissionId: input.permissionId } : {}),
        },
        input.operationId,
      );
    },

    async interrupt(input: ComposerInterruptInput) {
      return sendOrInterrupt(
        'sessions.interrupt',
        { sessionId: input.sessionId },
        input.operationId,
      );
    },

    async resolveOperation(input) {
      let raw: unknown;
      try {
        raw = await transport.request('operations.status', {
          operationId: input.operationId,
        });
      } catch (error) {
        const deterministic = deterministicProtocolCode(error);
        if (deterministic) {
          throw new ComposerGatewayError({
            code: deterministic,
            outcomeUnknown: false,
            operationId: input.operationId,
          });
        }
        throw new ComposerGatewayError({
          code: 'operation_outcome_unknown',
          outcomeUnknown: true,
          operationId: input.operationId,
        });
      }
      const validation = validateOperationLookup(raw);
      const lookup = validation.ok ? validation.value : null;
      if (!lookup || lookup.operationId !== input.operationId) {
        throw new ComposerGatewayError({
          code: 'operation_receipt_invalid',
          outcomeUnknown: true,
          operationId: input.operationId,
        });
      }
      if (lookup.state === 'not_seen') {
        return {
          operationId: input.operationId,
          state: 'not_seen' as const,
          errorCode: null,
        };
      }
      return {
        operationId: input.operationId,
        state: lookup.state,
        errorCode:
          lookup.state === 'rejected' || lookup.state === 'outcome_unknown'
            ? lookup.error?.code ?? 'operation_outcome_unknown'
            : null,
      };
    },

    async cancelPending(input: ComposerCancelInput): Promise<ComposerCancelReceipt> {
      return {
        operationId: input.operationId,
        state: 'not_cancelable',
        errorCode: 'cancel_unsupported',
      };
    },

    async uploadAttachment(
      input: ComposerUploadInput,
      uploadOptions?: { readonly signal?: AbortSignal },
    ): Promise<ComposerAttachmentReceipt> {
      const signal = uploadOptions?.signal;
      throwIfAborted(signal);
      const sender = transport.sendBinary;
      if (typeof sender !== 'function') {
        throw new ComposerGatewayError({ code: 'attachment_upload_failed' });
      }
      const sendBinary = sender.bind(transport);
      if (typeof options.platform.openAttachmentSource !== 'function') {
        throw new ComposerGatewayError({ code: 'attachment_pick_failed' });
      }
      const beginOperationId = nextOperationId();
      const begin = await requestOperation(
        'attachments.upload.begin',
        {
          sessionId: input.sessionId,
          kind: input.attachment.kind,
          name: input.attachment.name,
          mimeType: input.attachment.mimeType,
          sizeBytes: input.attachment.sizeBytes,
        },
        beginOperationId,
      );
      if (begin.state !== 'completed' || begin.resultRef?.kind !== 'upload') {
        throw new ComposerGatewayError({
          code: begin.error?.code ?? 'attachment_upload_failed',
          outcomeUnknown: begin.state === 'outcome_unknown' || begin.state === 'in_progress',
          operationId: beginOperationId,
        });
      }
      const uploadId = begin.resultRef.id;
      if (!UUID.test(uploadId)) {
        throw new ComposerGatewayError({
          code: 'operation_receipt_invalid',
          outcomeUnknown: true,
          operationId: beginOperationId,
        });
      }
      let source: ComposerAttachmentSource | null = null;
      try {
        let status = await readUploadStatus(uploadId);
        if (
          status.uploadId !== uploadId ||
          status.state !== 'open' ||
          status.totalBytes !== input.attachment.sizeBytes ||
          status.maxBytes < input.attachment.sizeBytes ||
          status.committedBytes !== 0 ||
          status.chunkSize < 1 ||
          status.chunkSize > MAX_BINARY_PAYLOAD
        ) {
          throw new ComposerGatewayError({ code: 'attachment_upload_failed' });
        }
        source = await options.platform.openAttachmentSource({
          sourceToken: input.attachment.sourceToken,
          sizeBytes: input.attachment.sizeBytes,
        });
        if (
          !source ||
          typeof source.read !== 'function' ||
          typeof source.close !== 'function'
        ) {
          throw new ComposerGatewayError({ code: 'attachment_upload_failed' });
        }
        const totalHasher = new ComposerSha256();
        let offset = 0;
        while (offset < input.attachment.sizeBytes) {
          throwIfAborted(signal);
          const expectedLength = Math.min(
            status.chunkSize,
            input.attachment.sizeBytes - offset,
          );
          const chunk = await source.read(offset, expectedLength, signal);
          throwIfAborted(signal);
          if (!(chunk instanceof Uint8Array) || chunk.byteLength !== expectedLength) {
            throw new ComposerGatewayError({ code: 'attachment_upload_failed' });
          }
          const encoded = encodeBinaryTransferFrame(
            {
              transferId: uploadId,
              kind: 'upload',
              offset,
              sha256: composerSha256(chunk),
              payload: chunk,
            },
            { maxPayloadBytes: status.chunkSize },
          );
          try {
            await sendBinary(encoded);
          } catch {
            throw new ComposerGatewayError({
              code: 'attachment_upload_failed',
            });
          }
          totalHasher.update(chunk);
          offset += expectedLength;
          status = await readUploadStatus(uploadId);
          if (
            status.uploadId !== uploadId ||
            status.state !== 'open' ||
            status.committedBytes !== offset
          ) {
            throw new ComposerGatewayError({ code: 'attachment_upload_failed' });
          }
        }
        throwIfAborted(signal);
        const completeOperationId = nextOperationId();
        const complete = await requestOperation(
          'attachments.upload.complete',
          {
            uploadId,
            totalBytes: offset,
            sha256: totalHasher.digestHex(),
          },
          completeOperationId,
        );
        if (complete.state !== 'completed' || complete.resultRef?.kind !== 'attachment') {
          throw new ComposerGatewayError({
            code: complete.error?.code ?? 'attachment_upload_failed',
            outcomeUnknown:
              complete.state === 'accepted' ||
              complete.state === 'in_progress' ||
              complete.state === 'outcome_unknown',
            operationId: completeOperationId,
          });
        }
        const attachmentId = complete.resultRef.id;
        if (!isMediaRefToken(attachmentId)) {
          throw new ComposerGatewayError({
            code: 'operation_receipt_invalid',
            outcomeUnknown: true,
            operationId: completeOperationId,
          });
        }
        return {
          attachmentId,
          name: input.attachment.name,
          kind: input.attachment.kind,
          mimeType: input.attachment.mimeType,
          sizeBytes: input.attachment.sizeBytes,
        };
      } catch (error) {
        if (signal?.aborted) cancelBestEffort(uploadId);
        if (error instanceof ComposerGatewayError) throw error;
        throw new ComposerGatewayError({ code: 'attachment_upload_failed' });
      } finally {
        try {
          await source?.close();
        } catch {
          // Closing an opaque native source is best effort after upload settlement.
        }
      }
    },

    async transcribeVoice(
      input: ComposerTranscribeInput,
    ): Promise<ComposerTranscriptionResult> {
      return {
        operationId: input.operationId,
        state: 'rejected',
        text: null,
        errorCode: 'voice_unsupported',
        safeToResendSameOperationId: false,
      };
    },

    dispose() {
      // The connection owns the shared transport; the client only owns its operation set.
      allocated.clear();
    },
  };
}

function validateUploadStatus(raw: unknown, expectedUploadId: string): UploadStatus | null {
  if (!isRecord(raw) || raw.uploadId !== expectedUploadId) return null;
  const allowed = new Set([
    'uploadId',
    'state',
    'chunkSize',
    'expiresAt',
    'maxBytes',
    'totalBytes',
    'committedBytes',
    'ranges',
    'attachmentId',
  ]);
  if (
    Object.keys(raw).length !== allowed.size ||
    Object.keys(raw).some((key) => !allowed.has(key))
  ) {
    return null;
  }
  if (
    typeof raw.uploadId !== 'string' ||
    !UUID.test(raw.uploadId) ||
    ![
      'open',
      'completing',
      'complete',
      'canceled',
      'failed',
      'outcome_unknown',
    ].includes(String(raw.state)) ||
    !isSafeInteger(raw.chunkSize, 1, MAX_BINARY_PAYLOAD) ||
    !isSafeInteger(raw.expiresAt, 1, Number.MAX_SAFE_INTEGER) ||
    !isSafeInteger(raw.maxBytes, 1, 256 * 1024 * 1024) ||
    !isSafeInteger(raw.totalBytes, 1, 64 * 1024 * 1024) ||
    !isSafeInteger(raw.committedBytes, 0, raw.totalBytes) ||
    !Array.isArray(raw.ranges) ||
    raw.ranges.length > 1 ||
    !(
      raw.attachmentId === null ||
      (isMediaRefToken(raw.attachmentId))
    )
  ) {
    return null;
  }
  for (const range of raw.ranges) {
    if (
      !isRecord(range) ||
      Object.keys(range).length !== 2 ||
      !isSafeInteger(range.offset, 0, raw.totalBytes) ||
      !isSafeInteger(range.length, 0, raw.totalBytes) ||
      range.offset + range.length > raw.totalBytes
    ) {
      return null;
    }
  }
  if (
    (raw.committedBytes === 0 && raw.ranges.length !== 0) ||
    (raw.committedBytes > 0 &&
      (raw.ranges.length !== 1 ||
        raw.ranges[0]?.offset !== 0 ||
        raw.ranges[0]?.length !== raw.committedBytes))
  ) {
    return null;
  }
  return raw as unknown as UploadStatus;
}

function deterministicProtocolCode(error: unknown): string | null {
  if (!isRecord(error)) return null;
  const code = typeof error.protocolCode === 'string' ? error.protocolCode : null;
  return code && DETERMINISTIC_PROTOCOL_ERRORS.has(code) ? code : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeInteger(
  value: unknown,
  min: number,
  max: number,
): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const error = new Error('attachment_upload_aborted');
  error.name = 'AbortError';
  throw error;
}
