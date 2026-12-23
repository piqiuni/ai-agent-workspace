import {
  type GatewaySourceRealReady,
  type GatewayStreamCursor,
  type GatewayStreamEvent,
  type GatewayStreamSubscription,
} from '../connect';
import { GatewaySourceError } from '../connect/gatewaySourceErrors';
import { createMobileOperationId } from '../../shared/mobileOperationIds';
import {
  MOBILE_MODEL_CATALOG_MAX_PAGES,
  MOBILE_MODEL_CATALOG_PAGE_ITEMS,
  MOBILE_MODEL_CHUNK_CHARS,
  MOBILE_MODEL_PROMPT_MAX_CHUNKS,
  MOBILE_MODEL_RECOVERY_MAX_PAGES,
} from './modelChunks';
import {
  validatePublicModelCatalog,
} from './modelValidation';
import { ModelOperationRejectedError } from './modelOperationErrors';
import {
  parseRecoveryPage,
  reassembleRecovery,
  type ParsedRecoveryPage,
} from './modelRecoveryWire';
import {
  exactKeys,
  isRecord,
  parsePageToken,
  safeText,
} from './modelWireCore';
import type {
  MobileModelAttemptState,
  MobileModelGatewayClient,
  ModelCursor,
  ModelOperationResolution,
  ModelPromptChunk,
  ModelRecoverySnapshot,
  ModelStreamEvent,
  ModelStreamSubscription,
  ModelUsage,
  PublicModelCatalog,
  PublicModelOption,
} from './types';

const CATALOG_METHOD = 'models.catalog';
const CATALOG_METHOD_REVISION = 2;
const PROMPT_METHOD = 'models.chat.prompt';
const PROMPT_METHOD_REVISION = 1;
const CHAT_CREATE_METHOD = 'models.chat.create';
const CHAT_CREATE_METHOD_REVISION = 1;
const CHAT_SEND_METHOD = 'models.chat.send';
const CHAT_SEND_METHOD_REVISION = 2;
const CHAT_CANCEL_METHOD = 'models.chat.cancel';
const CHAT_CANCEL_METHOD_REVISION = 1;
const CHAT_RECOVER_METHOD = 'models.chat.recover';
const CHAT_RECOVER_METHOD_REVISION = 2;
const CHAT_FOLLOW_METHOD = 'models.chat.follow';
const CHAT_FOLLOW_METHOD_REVISION = 1;
const OPERATIONS_STATUS_METHOD = 'operations.status';
const MODEL_ATTEMPT_TOPIC = 'model.attempt';
const MODEL_CONVERSATION_KIND = 'model.conversation';
const TERMINAL_STATES = new Set<MobileModelAttemptState>([
  'completed',
  'canceled',
  'failed_before_dispatch',
  'failed_upstream',
  'outcome_unknown',
]);
const OPERATION_STATES = new Set<ModelOperationResolution['state']>([
  'not_seen',
  'in_progress',
  'accepted',
  'completed',
  'rejected',
  'outcome_unknown',
  'expired',
]);

function supportsMethod(
  source: GatewaySourceRealReady,
  name: string,
  safety: 'read' | 'stream' | 'operation',
  revision: number,
): boolean {
  return source.capabilities.some(
    (capability) =>
      capability.support === 'supported' &&
      capability.methods.some(
        (method) =>
          method.name === name &&
          method.safety === safety &&
          method.revision === revision,
      ),
  );
}

function supportsDirectChat(source: GatewaySourceRealReady): boolean {
  return (
    supportsMethod(source, PROMPT_METHOD, 'operation', PROMPT_METHOD_REVISION) &&
    supportsMethod(source, CHAT_CREATE_METHOD, 'operation', CHAT_CREATE_METHOD_REVISION) &&
    supportsMethod(source, CHAT_SEND_METHOD, 'operation', CHAT_SEND_METHOD_REVISION) &&
    supportsMethod(source, CHAT_CANCEL_METHOD, 'operation', CHAT_CANCEL_METHOD_REVISION) &&
    supportsMethod(source, CHAT_RECOVER_METHOD, 'read', CHAT_RECOVER_METHOD_REVISION) &&
    supportsMethod(source, CHAT_FOLLOW_METHOD, 'stream', CHAT_FOLLOW_METHOD_REVISION)
  );
}

function catalogCapabilityFailure(
  source: GatewaySourceRealReady,
): string | null {
  if (supportsMethod(source, CATALOG_METHOD, 'read', CATALOG_METHOD_REVISION)) {
    return null;
  }
  const modelsCapabilities = source.capabilities.filter(
    (capability) => capability.id === 'core.models',
  );
  if (modelsCapabilities.some((capability) => capability.support === 'unknown')) {
    return 'model_catalog_unknown';
  }
  const methods = source.capabilities.flatMap((capability) => capability.methods);
  const matching = methods.find((method) => method.name === CATALOG_METHOD);
  if (
    matching &&
    (matching.revision !== CATALOG_METHOD_REVISION || matching.safety !== 'read')
  ) {
    return 'model_catalog_incompatible';
  }
  return 'model_catalog_unsupported';
}

function catalogRequestFailure(error: unknown): string {
  if (error instanceof GatewaySourceError) {
    if (error.code === 'permission-denied') return 'model_catalog_permission_denied';
    if (error.code === 'unsupported-capability' || error.code === 'unsupported-method') {
      return 'model_catalog_unsupported';
    }
    if (error.code === 'incompatible') return 'model_catalog_incompatible';
    if (error.code === 'offline' || error.code === 'transport-unavailable') {
      return 'model_catalog_offline';
    }
    if (error.code === 'unknown' || error.code === 'not-ready') {
      return 'model_catalog_unknown';
    }
  }
  const message = error instanceof Error ? error.message : '';
  return message.startsWith('model_catalog_')
    ? message
    : 'model_catalog_unavailable';
}

function operationResultRef(value: unknown, expectedKind: string): string {
  if (!isRecord(value)) throw new Error('model_operation_receipt_invalid');
  if (value.state === 'rejected') {
    throw new ModelOperationRejectedError(receiptErrorCode(value));
  }
  if (value.state !== 'accepted' && value.state !== 'completed') {
    throw new Error('model_operation_not_accepted');
  }
  if (value.fingerprintMatched === false) {
    throw new Error('model_operation_receipt_mismatch');
  }
  const ref = value.resultRef;
  if (
    !isRecord(ref) ||
    ref.kind !== expectedKind ||
    typeof ref.id !== 'string' ||
    ref.id.length === 0 ||
    ref.id.length > 256
  ) {
    throw new Error('model_operation_result_missing');
  }
  return ref.id;
}

function validateOperationSuccess(value: unknown): void {
  if (!isRecord(value)) throw new Error('model_operation_receipt_invalid');
  if (value.state === 'rejected') {
    throw new ModelOperationRejectedError(receiptErrorCode(value));
  }
  if (value.state !== 'accepted' && value.state !== 'completed') {
    throw new Error('model_operation_not_accepted');
  }
  if (value.fingerprintMatched === false) {
    throw new Error('model_operation_receipt_mismatch');
  }
}

function receiptErrorCode(value: Record<string, unknown>): string {
  return isRecord(value.error) && safeText(value.error.code, 64)
    ? value.error.code
    : 'model_operation_rejected';
}

function parseUsage(value: unknown): ModelUsage | null {
  if (value === null) return null;
  if (
    !isRecord(value) ||
    !exactKeys(value, ['inputTokens', 'outputTokens', 'totalTokens'])
  ) {
    return null;
  }
  const parts = [value.inputTokens, value.outputTokens, value.totalTokens];
  if (
    parts.some(
      (part) =>
        part !== null &&
        (typeof part !== 'number' || !Number.isSafeInteger(part) || part < 0),
    )
  ) {
    return null;
  }
  return Object.freeze({
    inputTokens: value.inputTokens as number | null,
    outputTokens: value.outputTokens as number | null,
    totalTokens: value.totalTokens as number | null,
  });
}

function parseModelStreamEvent(
  value: unknown,
  expectedAttemptId: string,
  cursor: ModelCursor,
): ModelStreamEvent | null {
  if (!isRecord(value) || value.attemptId !== expectedAttemptId) return null;
  if (value.type === 'text_delta' || value.type === 'reasoning_delta') {
    if (
      !exactKeys(value, ['type', 'attemptId', 'delta']) ||
      typeof value.delta !== 'string' ||
      value.delta.length > MOBILE_MODEL_CHUNK_CHARS
    ) {
      return null;
    }
    return Object.freeze({
      type: value.type,
      attemptId: expectedAttemptId,
      cursor: Object.freeze({ ...cursor }),
      delta: value.delta,
    });
  }
  if (value.type === 'usage') {
    if (!exactKeys(value, ['type', 'attemptId', 'usage'])) return null;
    const usage = parseUsage(value.usage);
    if (!usage) return null;
    return Object.freeze({
      type: 'usage',
      attemptId: expectedAttemptId,
      cursor: Object.freeze({ ...cursor }),
      usage,
    });
  }
  if (value.type === 'finish') {
    if (
      !exactKeys(value, ['type', 'attemptId', 'state', 'usage', 'errorCode']) ||
      !TERMINAL_STATES.has(value.state as MobileModelAttemptState) ||
      !(value.errorCode === null || safeText(value.errorCode))
    ) {
      return null;
    }
    const usage = parseUsage(value.usage);
    if (value.usage !== null && !usage) return null;
    return Object.freeze({
      type: 'finish',
      attemptId: expectedAttemptId,
      cursor: Object.freeze({ ...cursor }),
      state: value.state as Exclude<MobileModelAttemptState, 'queued' | 'in_flight'>,
      usage,
      errorCode: value.errorCode as string | null,
    });
  }
  return null;
}

function projectCatalogForCapabilities(
  source: GatewaySourceRealReady,
  catalog: PublicModelCatalog,
): PublicModelCatalog {
  if (supportsDirectChat(source)) return catalog;
  const models = catalog.models.map((model): PublicModelOption =>
    Object.freeze({ ...model, available: false }),
  );
  return Object.freeze({
    models: Object.freeze(models),
    assistants: catalog.assistants,
  });
}

function parseOperationResolution(
  value: unknown,
  expectedOperationId: string,
): ModelOperationResolution {
  if (!isRecord(value) || value.operationId !== expectedOperationId) {
    throw new Error('model_operation_status_invalid');
  }
  const state = value.state;
  if (typeof state !== 'string' || !OPERATION_STATES.has(state as ModelOperationResolution['state'])) {
    throw new Error('model_operation_status_invalid');
  }
  let resultRef: ModelOperationResolution['resultRef'] = null;
  if (value.resultRef !== undefined) {
    if (
      !isRecord(value.resultRef) ||
      !safeText(value.resultRef.kind, 64) ||
      !safeText(value.resultRef.id, 256)
    ) {
      throw new Error('model_operation_status_invalid');
    }
    resultRef = Object.freeze({
      kind: value.resultRef.kind,
      id: value.resultRef.id,
    });
  }
  const errorCode =
    isRecord(value.error) && safeText(value.error.code, 64)
      ? value.error.code
      : null;
  return Object.freeze({
    operationId: expectedOperationId,
    state: state as ModelOperationResolution['state'],
    resultRef,
    errorCode,
  });
}

function validatePromptChunks(
  promptId: string,
  chunks: readonly ModelPromptChunk[],
): void {
  if (
    !safeText(promptId, 128) ||
    chunks.length < 1 ||
    chunks.length > MOBILE_MODEL_PROMPT_MAX_CHUNKS
  ) {
    throw new Error('model_prompt_invalid');
  }
  chunks.forEach((chunk, index) => {
    if (
      chunk.index !== index ||
      chunk.totalChunks !== chunks.length ||
      !safeText(chunk.operationId, 36) ||
      typeof chunk.content !== 'string' ||
      chunk.content.length < 1 ||
      chunk.content.length > MOBILE_MODEL_CHUNK_CHARS
    ) {
      throw new Error('model_prompt_invalid');
    }
  });
}

export function createGatewayModelClient(
  source: GatewaySourceRealReady,
): MobileModelGatewayClient {
  async function getCatalog(): Promise<PublicModelCatalog> {
    const capabilityFailure = catalogCapabilityFailure(source);
    if (capabilityFailure) throw new Error(capabilityFailure);
    const models: unknown[] = [];
    const assistants: unknown[] = [];
    const seenTokens = new Set<string>();
    let pageToken: string | null = null;
    for (let pageIndex = 0; pageIndex < MOBILE_MODEL_CATALOG_MAX_PAGES; pageIndex += 1) {
      let raw: unknown;
      try {
        raw = await source.request(
          CATALOG_METHOD,
          pageToken === null ? {} : { pageToken },
        );
      } catch (error) {
        throw new Error(catalogRequestFailure(error));
      }
      if (
        !isRecord(raw) ||
        !exactKeys(raw, ['models', 'assistants', 'nextPageToken']) ||
        !Array.isArray(raw.models) ||
        !Array.isArray(raw.assistants) ||
        raw.models.length > MOBILE_MODEL_CATALOG_PAGE_ITEMS ||
        raw.assistants.length > MOBILE_MODEL_CATALOG_PAGE_ITEMS
      ) {
        throw new Error('model_catalog_page_invalid');
      }
      const nextToken = parsePageToken(raw.nextPageToken);
      models.push(...raw.models);
      assistants.push(...raw.assistants);
      if (models.length > 200 || assistants.length > 200) {
        throw new Error('model_catalog_too_large');
      }
      if (nextToken === null) {
        const catalog = validatePublicModelCatalog({ models, assistants });
        if (!catalog) throw new Error('model_catalog_invalid');
        return projectCatalogForCapabilities(source, catalog);
      }
      if (seenTokens.has(nextToken)) throw new Error('model_catalog_page_loop');
      seenTokens.add(nextToken);
      pageToken = nextToken;
    }
    throw new Error('model_catalog_page_limit');
  }

  async function recover(input: {
    readonly chatId: string;
    readonly attemptId: string;
    readonly cursor: ModelCursor;
  }): Promise<ModelRecoverySnapshot> {
    const pages: ParsedRecoveryPage[] = [];
    const seenTokens = new Set<string>();
    let pageToken: string | null = null;
    for (let pageIndex = 0; pageIndex < MOBILE_MODEL_RECOVERY_MAX_PAGES; pageIndex += 1) {
      const raw = await source.request(CHAT_RECOVER_METHOD, {
        chatId: input.chatId,
        attemptId: input.attemptId,
        ...(pageToken === null ? {} : { pageToken }),
      });
      const page = parseRecoveryPage(raw, input.chatId, input.attemptId);
      pages.push(page);
      if (page.nextPageToken === null) {
        return reassembleRecovery(input.chatId, input.attemptId, pages);
      }
      if (seenTokens.has(page.nextPageToken)) {
        throw new Error('model_recovery_page_loop');
      }
      seenTokens.add(page.nextPageToken);
      pageToken = page.nextPageToken;
    }
    throw new Error('model_recovery_page_limit');
  }

  return {
    getCatalog,

    async preparePrompt(input: {
      readonly promptId: string;
      readonly chunks: readonly ModelPromptChunk[];
    }) {
      validatePromptChunks(input.promptId, input.chunks);
      for (const chunk of input.chunks) {
        const receipt = await source.request(
          PROMPT_METHOD,
          {
            promptId: input.promptId,
            index: chunk.index,
            totalChunks: chunk.totalChunks,
            content: chunk.content,
          },
          { operationId: chunk.operationId },
        );
        if (operationResultRef(receipt, 'model_prompt') !== input.promptId) {
          throw new Error('model_prompt_receipt_invalid');
        }
      }
    },

    async createChat(input: {
      readonly assistantId: string | null;
      readonly operationId: string;
    }) {
      const receipt = await source.request(
        CHAT_CREATE_METHOD,
        { assistantId: input.assistantId },
        { operationId: input.operationId },
      );
      return { chatId: operationResultRef(receipt, 'model_chat') };
    },

    async dispatchSend(input) {
      const receipt = await source.request(
        CHAT_SEND_METHOD,
        {
          chatId: input.chatId,
          endpointId: input.endpointId,
          modelId: input.modelId,
          assistantId: input.assistantId,
          promptId: input.promptId,
        },
        { operationId: input.operationId },
      );
      return {
        chatId: input.chatId,
        attemptId: operationResultRef(receipt, 'model_attempt'),
      };
    },

    async cancel(input: { readonly chatId: string; readonly attemptId: string }) {
      const receipt = await source.request(
        CHAT_CANCEL_METHOD,
        { chatId: input.chatId, attemptId: input.attemptId },
        { operationId: createMobileOperationId() },
      );
      validateOperationSuccess(receipt);
    },

    recover,

    async resolveOperation(input): Promise<ModelOperationResolution> {
      const raw = await source.request(OPERATIONS_STATUS_METHOD, {
        operationId: input.operationId,
      });
      return parseOperationResolution(raw, input.operationId);
    },

    async stream(input): Promise<ModelStreamSubscription> {
      if (
        !Number.isSafeInteger(input.cursor.sequence) ||
        input.cursor.sequence < 1 ||
        !input.cursor.epoch
      ) {
        throw new Error('model_cursor_required');
      }
      let subscription: GatewayStreamSubscription | null = null;
      let resolveReady: (value: GatewayStreamSubscription) => void = () => undefined;
      const ready = new Promise<GatewayStreamSubscription>((resolve) => {
        resolveReady = resolve;
      });
      let closedByClient = false;
      let disconnected = false;
      let ackTimer: ReturnType<typeof setTimeout> | null = null;
      let ackInFlight = false;
      let pendingAck: GatewayStreamCursor | null = null;

      const notifyDisconnect = (): void => {
        if (closedByClient || disconnected) return;
        disconnected = true;
        input.onDisconnect();
      };

      const flushAck = async (): Promise<void> => {
        if (ackInFlight || !pendingAck || closedByClient) return;
        const cursor = pendingAck;
        pendingAck = null;
        ackInFlight = true;
        try {
          const active = await ready;
          if (!closedByClient) await active.ack(cursor);
        } catch {
          notifyDisconnect();
        } finally {
          ackInFlight = false;
          if (pendingAck && !closedByClient) scheduleAck();
        }
      };

      const scheduleAck = (): void => {
        if (ackTimer || ackInFlight || closedByClient || !pendingAck) return;
        ackTimer = setTimeout(() => {
          ackTimer = null;
          void flushAck();
        }, 0);
      };

      const queueAck = (cursor: GatewayStreamCursor): void => {
        pendingAck = cursor;
        scheduleAck();
      };

      const handleGatewayEvent = async (event: GatewayStreamEvent): Promise<void> => {
        if (event.kind === 'delta') {
          if (
            event.cursor.streamId !== input.attemptId ||
            event.cursor.epoch !== input.cursor.epoch
          ) {
            notifyDisconnect();
            return;
          }
          const mapped = parseModelStreamEvent(event.delta, input.attemptId, {
            epoch: event.cursor.epoch,
            sequence: event.cursor.seq,
          });
          if (!mapped) throw new Error('model_stream_event_invalid');
          await input.onEvent(mapped);
          queueAck(event.cursor);
          return;
        }
        notifyDisconnect();
      };

      subscription = await source.openStream({
        method: CHAT_FOLLOW_METHOD,
        params: {
          topic: MODEL_ATTEMPT_TOPIC,
          target: { kind: MODEL_CONVERSATION_KIND, id: input.chatId },
          fromCursor: {
            streamId: input.attemptId,
            epoch: input.cursor.epoch,
            seq: input.cursor.sequence,
          },
        },
        onEvent: handleGatewayEvent,
        onInvalidated: () => notifyDisconnect(),
      });
      if (closedByClient || disconnected) {
        await subscription.close();
        throw new Error('model_stream_disconnected');
      }
      resolveReady(subscription);

      return {
        close: async () => {
          if (closedByClient) return;
          closedByClient = true;
          if (ackTimer) clearTimeout(ackTimer);
          ackTimer = null;
          pendingAck = null;
          await subscription?.close();
        },
      };
    },
  };
}

export class GatewayModelClientBinding implements MobileModelGatewayClient {
  #client: MobileModelGatewayClient | null = null;

  constructor(source: GatewaySourceRealReady) {
    this.setSource(source);
  }

  setSource(source: GatewaySourceRealReady): void {
    this.#client = createGatewayModelClient(source);
  }

  clearSource(): void {
    this.#client = null;
  }

  get connected(): boolean {
    return this.#client !== null;
  }

  getCatalog() {
    return this.#require().getCatalog();
  }

  preparePrompt(input: Parameters<MobileModelGatewayClient['preparePrompt']>[0]) {
    return this.#require().preparePrompt(input);
  }

  createChat(input: Parameters<MobileModelGatewayClient['createChat']>[0]) {
    return this.#require().createChat(input);
  }

  dispatchSend(input: Parameters<MobileModelGatewayClient['dispatchSend']>[0]) {
    return this.#require().dispatchSend(input);
  }

  stream(input: Parameters<MobileModelGatewayClient['stream']>[0]) {
    return this.#require().stream(input);
  }

  cancel(input: Parameters<MobileModelGatewayClient['cancel']>[0]) {
    return this.#require().cancel(input);
  }

  recover(input: Parameters<MobileModelGatewayClient['recover']>[0]) {
    return this.#require().recover(input);
  }

  resolveOperation(input: Parameters<MobileModelGatewayClient['resolveOperation']>[0]) {
    return this.#require().resolveOperation(input);
  }

  #require(): MobileModelGatewayClient {
    if (!this.#client) {
      throw new GatewaySourceError({
        code: 'offline',
        safeToRetrySameOperation: true,
      });
    }
    return this.#client;
  }
}
