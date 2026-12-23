export type PublicCapabilityState = 'supported' | 'unsupported' | 'unknown';
export type PublicModelProtocol =
  | 'openai-compatible-chat'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'gemini-generate-content';

export interface PublicModelOption {
  readonly key: string;
  readonly endpointId: string;
  readonly modelId: string;
  readonly displayName: string;
  readonly protocol: PublicModelProtocol;
  readonly available: boolean;
  readonly streaming: PublicCapabilityState;
  readonly toolCalling: PublicCapabilityState;
  readonly imageInput: PublicCapabilityState;
}

export interface PublicAssistantOption {
  readonly id: string;
  readonly displayName: string;
  readonly defaultModelKey: string | null;
  readonly defaultModelLabel: string | null;
}

export interface PublicModelCatalog {
  readonly models: readonly PublicModelOption[];
  readonly assistants: readonly PublicAssistantOption[];
}

export interface MobileModelMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly reasoning: string;
  readonly attemptId: string | null;
  readonly createdAt: number;
}

export type MobileModelAttemptState =
  | 'queued'
  | 'in_flight'
  | 'completed'
  | 'canceled'
  | 'failed_before_dispatch'
  | 'failed_upstream'
  | 'outcome_unknown';

export interface ModelUsage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
}

export interface ModelCursor {
  readonly epoch: string;
  readonly sequence: number;
}

export interface ModelAttemptView {
  readonly attemptId: string;
  readonly state: MobileModelAttemptState;
  readonly cursor: ModelCursor;
  readonly cancelRequested: boolean;
  readonly usage: ModelUsage | null;
  readonly errorCode: string | null;
}

export interface ModelSendResult {
  readonly chatId: string;
  readonly messages: readonly MobileModelMessage[];
  readonly attempt: ModelAttemptView;
}

export interface ModelRecoverySnapshot {
  readonly chatId: string;
  readonly messages: readonly MobileModelMessage[];
  readonly attempt: ModelAttemptView;
}

export type ModelStreamEvent =
  | {
      readonly type: 'text_delta';
      readonly attemptId: string;
      readonly cursor: ModelCursor;
      readonly delta: string;
    }
  | {
      readonly type: 'reasoning_delta';
      readonly attemptId: string;
      readonly cursor: ModelCursor;
      readonly delta: string;
    }
  | {
      readonly type: 'usage';
      readonly attemptId: string;
      readonly cursor: ModelCursor;
      readonly usage: ModelUsage;
    }
  | {
      readonly type: 'finish';
      readonly attemptId: string;
      readonly cursor: ModelCursor;
      readonly state: Extract<
        MobileModelAttemptState,
        'completed' | 'canceled' | 'failed_before_dispatch' | 'failed_upstream' | 'outcome_unknown'
      >;
      readonly usage: ModelUsage | null;
      readonly errorCode: string | null;
    };

export interface ModelStreamSubscription {
  close(): void | Promise<void>;
}

export interface ModelPromptChunk {
  readonly operationId: string;
  readonly index: number;
  readonly totalChunks: number;
  readonly content: string;
}

export type ModelOperationState =
  | 'not_seen'
  | 'in_progress'
  | 'accepted'
  | 'completed'
  | 'rejected'
  | 'outcome_unknown'
  | 'expired';

export interface ModelOperationResolution {
  readonly operationId: string;
  readonly state: ModelOperationState;
  readonly resultRef: {
    readonly kind: string;
    readonly id: string;
  } | null;
  readonly errorCode: string | null;
}

export type MobileModelPendingPhase = 'prompt' | 'create_chat' | 'send';

export interface MobileModelPendingOperation {
  readonly operationId: string;
  readonly phase: MobileModelPendingPhase;
  readonly promptId: string;
  readonly promptChunks: readonly ModelPromptChunk[];
  readonly createOperationId: string | null;
  readonly chatId: string | null;
  readonly attemptId: string | null;
}

export interface MobileModelDispatchSendResult {
  readonly chatId: string;
  readonly attemptId: string;
}

export interface MobileModelGatewayClient {
  getCatalog(): Promise<PublicModelCatalog>;
  preparePrompt(input: {
    readonly promptId: string;
    readonly chunks: readonly ModelPromptChunk[];
  }): Promise<void>;
  createChat(input: {
    readonly assistantId: string | null;
    readonly operationId: string;
  }): Promise<{ readonly chatId: string }>;
  dispatchSend(input: {
    readonly operationId: string;
    readonly chatId: string;
    readonly endpointId: string;
    readonly modelId: string;
    readonly assistantId: string | null;
    readonly promptId: string;
  }): Promise<MobileModelDispatchSendResult>;
  stream(input: {
    readonly chatId: string;
    readonly attemptId: string;
    readonly cursor: ModelCursor;
    readonly onEvent: (event: ModelStreamEvent) => void;
    readonly onDisconnect: () => void;
  }): Promise<ModelStreamSubscription>;
  cancel(input: { readonly chatId: string; readonly attemptId: string }): Promise<void>;
  recover(input: {
    readonly chatId: string;
    readonly attemptId: string;
    readonly cursor: ModelCursor;
  }): Promise<ModelRecoverySnapshot>;
  resolveOperation(input: {
    readonly operationId: string;
  }): Promise<ModelOperationResolution>;
}

export type MobileModelPhase =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'submitting'
  | 'streaming'
  | 'recovering'
  | 'offline'
  | 'error'
  | 'disposed';

export interface MobileModelState {
  readonly phase: MobileModelPhase;
  readonly catalog: PublicModelCatalog;
  readonly selectedModelKey: string | null;
  readonly selectedAssistantId: string | null;
  readonly chatId: string | null;
  readonly messages: readonly MobileModelMessage[];
  readonly attempt: ModelAttemptView | null;
  readonly cancelRequested: boolean;
  readonly errorCode: string | null;
  readonly recoveredFromCursor: ModelCursor | null;
  readonly pendingOperation: MobileModelPendingOperation | null;
  readonly confirmedSendOperationId: string | null;
}

export const EMPTY_MODEL_CATALOG: PublicModelCatalog = Object.freeze({
  models: Object.freeze([]),
  assistants: Object.freeze([]),
});

export const INITIAL_MOBILE_MODEL_STATE: MobileModelState = Object.freeze({
  phase: 'idle',
  catalog: EMPTY_MODEL_CATALOG,
  selectedModelKey: null,
  selectedAssistantId: null,
  chatId: null,
  messages: Object.freeze([]),
  attempt: null,
  cancelRequested: false,
  errorCode: null,
  recoveredFromCursor: null,
  pendingOperation: null,
  confirmedSendOperationId: null,
});
