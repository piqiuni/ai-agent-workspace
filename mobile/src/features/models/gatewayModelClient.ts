import type {
  GatewaySourceRealReady,
  GatewayStreamCursor,
  GatewayStreamEvent,
  GatewayStreamSubscription,
} from '../connect';
import { createMobileOperationId } from '../../shared/mobileOperationIds';
import { validatePublicModelCatalog, validateRecoverySnapshot } from './modelValidation';
import type {
  MobileModelAttemptState,
  MobileModelGatewayClient,
  ModelCursor,
  ModelRecoverySnapshot,
  ModelStreamEvent,
  ModelStreamSubscription,
  ModelUsage,
  PublicModelCatalog,
  PublicModelOption,
} from './types';

const CATALOG_METHOD = 'models.catalog';
const CHAT_CREATE_METHOD = 'models.chat.create';
const CHAT_SEND_METHOD = 'models.chat.send';
const CHAT_CANCEL_METHOD = 'models.chat.cancel';
const CHAT_RECOVER_METHOD = 'models.chat.recover';
const CHAT_FOLLOW_METHOD = 'models.chat.follow';
const MODEL_ATTEMPT_TOPIC = 'model.attempt';
const MODEL_CONVERSATION_KIND = 'model.conversation';
const TERMINAL_STATES = new Set<MobileModelAttemptState>([
  'completed',
  'canceled',
  'failed_before_dispatch',
  'failed_upstream',
  'outcome_unknown',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && keys.every((key) => expected.includes(key));
}

function supportsMethod(
  source: GatewaySourceRealReady,
  name: string,
  safety: 'read' | 'stream' | 'operation',
): boolean {
  return source.capabilities.some(
    (capability) =>
      capability.support === 'supported' &&
      capability.methods.some((method) => method.name === name && method.safety === safety),
  );
}

function supportsDirectChat(source: GatewaySourceRealReady): boolean {
  return (
    supportsMethod(source, CHAT_CREATE_METHOD, 'operation') &&
    supportsMethod(source, CHAT_SEND_METHOD, 'operation') &&
    supportsMethod(source, CHAT_CANCEL_METHOD, 'operation') &&
    supportsMethod(source, CHAT_RECOVER_METHOD, 'read') &&
    supportsMethod(source, CHAT_FOLLOW_METHOD, 'stream')
  );
}

function operationResultRef(value: unknown, expectedKind: string): string {
  if (!isRecord(value)) throw new Error('model_operation_receipt_invalid');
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
  if (value.state !== 'accepted' && value.state !== 'completed') {
    throw new Error('model_operation_not_accepted');
  }
  if (value.fingerprintMatched === false) {
    throw new Error('model_operation_receipt_mismatch');
  }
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
      value.delta.length > 200_000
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
      !(value.errorCode === null || typeof value.errorCode === 'string') ||
      (typeof value.errorCode === 'string' && value.errorCode.length > 256)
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
  const models = catalog.models.map((model): PublicModelOption => {
    return Object.freeze({ ...model, available: false });
  });
  return Object.freeze({
    models: Object.freeze(models),
    assistants: catalog.assistants,
  });
}

export function createGatewayModelClient(
  source: GatewaySourceRealReady,
): MobileModelGatewayClient {
  return {
    async getCatalog(): Promise<PublicModelCatalog> {
      if (!supportsMethod(source, CATALOG_METHOD, 'read')) {
        throw new Error('model_catalog_unavailable');
      }
      const raw = await source.request(CATALOG_METHOD, {});
      const catalog = validatePublicModelCatalog(raw);
      if (!catalog) throw new Error('model_catalog_invalid');
      return projectCatalogForCapabilities(source, catalog);
    },

    async createChat(input: { readonly assistantId: string | null }) {
      const receipt = await source.request(
        CHAT_CREATE_METHOD,
        { assistantId: input.assistantId },
        { operationId: createMobileOperationId() },
      );
      return { chatId: operationResultRef(receipt, 'model_chat') };
    },

    async send(input) {
      const receipt = await source.request(
        CHAT_SEND_METHOD,
        {
          chatId: input.chatId,
          endpointId: input.endpointId,
          modelId: input.modelId,
          assistantId: input.assistantId,
          content: input.content,
        },
        { operationId: input.operationId },
      );
      const attemptId = operationResultRef(receipt, 'model_attempt');
      const raw = await source.request(CHAT_RECOVER_METHOD, {
        chatId: input.chatId,
        attemptId,
      });
      const snapshot = validateRecoverySnapshot(raw);
      if (
        !snapshot ||
        snapshot.chatId !== input.chatId ||
        snapshot.attempt.attemptId !== attemptId
      ) {
        throw new Error('model_send_snapshot_invalid');
      }
      return snapshot;
    },

    async cancel(input: { readonly chatId: string; readonly attemptId: string }) {
      const receipt = await source.request(
        CHAT_CANCEL_METHOD,
        { chatId: input.chatId, attemptId: input.attemptId },
        { operationId: createMobileOperationId() },
      );
      validateOperationSuccess(receipt);
    },

    async recover(input): Promise<ModelRecoverySnapshot> {
      const raw = await source.request(CHAT_RECOVER_METHOD, {
        chatId: input.chatId,
        attemptId: input.attemptId,
      });
      const snapshot = validateRecoverySnapshot(raw);
      if (
        !snapshot ||
        snapshot.chatId !== input.chatId ||
        snapshot.attempt.attemptId !== input.attemptId
      ) {
        throw new Error('model_recovery_snapshot_invalid');
      }
      return snapshot;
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
        if (event.kind === 'snapshot') {
          notifyDisconnect();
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
