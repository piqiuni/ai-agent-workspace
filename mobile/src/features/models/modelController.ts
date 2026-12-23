import {
  isModelCursor,
  validatePublicModelCatalog,
  validateRecoverySnapshot,
} from './modelValidation';
import {
  MOBILE_MODEL_PROMPT_MAX_CHARS,
  splitModelText,
} from './modelChunks';
import {
  EMPTY_MODEL_CATALOG,
  INITIAL_MOBILE_MODEL_STATE,
  type MobileModelAttemptState,
  type MobileModelGatewayClient,
  type MobileModelMessage,
  type MobileModelPendingOperation,
  type MobileModelState,
  type ModelAttemptView,
  type ModelCursor,
  type ModelOperationResolution,
  type ModelPromptChunk,
  type ModelRecoverySnapshot,
  type ModelStreamEvent,
  type ModelStreamSubscription,
  type PublicModelOption,
} from './types';
import {
  createMobileOperationUuid,
  isMobileOperationId,
} from '../../shared/mobileOperationIds';
import { isModelOperationRejectedError } from './modelOperationErrors';

const DEFAULT_OPERATION_POLL_DELAYS_MS = Object.freeze([250, 500, 1_000, 2_000]);

export interface MobileModelControllerOptions {
  readonly pollDelaysMs?: readonly number[];
  readonly sleep?: (delayMs: number, signal: AbortSignal) => Promise<void>;
}

function activeAttempt(state: MobileModelAttemptState): boolean {
  return state === 'queued' || state === 'in_flight';
}

function nextCursor(cursor: ModelCursor, sequence: number): ModelCursor {
  return Object.freeze({ epoch: cursor.epoch, sequence });
}

function promptChunks(content: string): readonly ModelPromptChunk[] {
  const chunks = splitModelText(content);
  return Object.freeze(
    chunks.map((text, index) =>
      Object.freeze({
        operationId: createMobileOperationUuid(),
        index,
        totalChunks: chunks.length,
        content: text,
      }),
    ),
  );
}

function createPendingOperation(
  operationId: string,
  content: string,
  chatId: string | null,
): MobileModelPendingOperation {
  return Object.freeze({
    operationId,
    phase: 'prompt',
    promptId: createMobileOperationUuid(),
    promptChunks: promptChunks(content),
    createOperationId: chatId ? null : createMobileOperationUuid(),
    chatId,
    attemptId: null,
  });
}

function operationSucceeded(resolution: ModelOperationResolution): boolean {
  return resolution.state === 'accepted' || resolution.state === 'completed';
}

export class MobileModelController {
  private readonly client: MobileModelGatewayClient;
  private readonly listeners = new Set<(state: MobileModelState) => void>();
  private state: MobileModelState = INITIAL_MOBILE_MODEL_STATE;
  private generation = 0;
  private subscription: ModelStreamSubscription | null = null;
  private recoveryPromise: Promise<boolean> | null = null;
  private pollAbort: AbortController | null = null;
  private readonly pollDelaysMs: readonly number[];
  private readonly sleep: (delayMs: number, signal: AbortSignal) => Promise<void>;

  constructor(client: MobileModelGatewayClient, options: MobileModelControllerOptions = {}) {
    this.client = client;
    this.pollDelaysMs = options.pollDelaysMs ?? DEFAULT_OPERATION_POLL_DELAYS_MS;
    this.sleep = options.sleep ?? sleepWithSignal;
  }

  getState(): MobileModelState {
    return this.state;
  }

  subscribe(listener: (state: MobileModelState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.isDisposed()) return;
    this.setState({ ...this.state, phase: 'loading', errorCode: null });
    try {
      const catalog = validatePublicModelCatalog(await this.client.getCatalog());
      if (!catalog) {
        this.setError('model_catalog_invalid');
        return;
      }
      const firstSelectable =
        catalog.models.find(
          (model) => model.available && model.streaming === 'supported',
        ) ?? null;
      const firstAssistant = catalog.assistants[0] ?? null;
      const assistantDefault = firstAssistant?.defaultModelKey
        ? catalog.models.find(
            (model) =>
              model.key === firstAssistant.defaultModelKey &&
              model.available &&
              model.streaming === 'supported',
          ) ?? null
        : null;
      this.setState({
        ...this.state,
        phase: 'ready',
        catalog,
        selectedModelKey: assistantDefault?.key ?? firstSelectable?.key ?? null,
        selectedAssistantId: firstAssistant?.id ?? null,
        errorCode: null,
      });
    } catch {
      this.setError('model_catalog_unavailable');
    }
  }

  selectModel(key: string): boolean {
    if (this.state.phase === 'disposed') return false;
    const model = this.selectableModel(key);
    if (!model) return false;
    this.setState({ ...this.state, selectedModelKey: key, errorCode: null });
    return true;
  }

  selectAssistant(assistantId: string | null): boolean {
    if (this.state.phase === 'disposed') return false;
    if (assistantId === null) {
      this.setState({ ...this.state, selectedAssistantId: null });
      return true;
    }
    const assistant = this.state.catalog.assistants.find((entry) => entry.id === assistantId);
    if (!assistant) return false;
    const model = assistant.defaultModelKey
      ? this.selectableModel(assistant.defaultModelKey)
      : null;
    this.setState({
      ...this.state,
      selectedAssistantId: assistantId,
      selectedModelKey: model?.key ?? this.state.selectedModelKey,
    });
    return true;
  }

  async send(input: {
    readonly operationId: string;
    readonly content: string;
  }): Promise<boolean> {
    if (
      this.state.phase !== 'ready' ||
      this.hasActiveAttempt() ||
      this.state.pendingOperation !== null ||
      !isMobileOperationId(input.operationId) ||
      !input.content.trim() ||
      input.content.length > MOBILE_MODEL_PROMPT_MAX_CHARS
    ) {
      return false;
    }
    const model = this.state.selectedModelKey
      ? this.selectableModel(this.state.selectedModelKey)
      : null;
    if (!model) {
      this.setError('model_not_streaming');
      return false;
    }
    let journal: MobileModelPendingOperation;
    try {
      journal = createPendingOperation(
        input.operationId,
        input.content,
        this.state.chatId,
      );
    } catch {
      this.setState({
        ...this.state,
        phase: 'error',
        errorCode: 'model_operation_unavailable',
      });
      return false;
    }
    this.setState({
      ...this.state,
      phase: 'submitting',
      errorCode: null,
      recoveredFromCursor: null,
      pendingOperation: journal,
      confirmedSendOperationId: null,
    });
    try {
      await this.client.preparePrompt({
        promptId: journal.promptId,
        chunks: journal.promptChunks,
      });
      let chatId = this.state.chatId;
      if (!chatId) {
        const createOperationId = journal.createOperationId;
        if (!createOperationId) throw new Error('model_create_operation_missing');
        journal = { ...journal, phase: 'create_chat' };
        this.setState({ ...this.state, pendingOperation: journal });
        const created = await this.client.createChat({
          assistantId: this.state.selectedAssistantId,
          operationId: createOperationId,
        });
        if (!created.chatId || created.chatId.length > 256) {
          throw new Error('chat_create_failed');
        }
        chatId = created.chatId;
        journal = { ...journal, chatId };
        this.setState({ ...this.state, chatId, pendingOperation: journal });
      }
      journal = { ...journal, phase: 'send' };
      this.setState({ ...this.state, pendingOperation: journal });
      const dispatched = await this.client.dispatchSend({
        operationId: input.operationId,
        chatId,
        endpointId: model.endpointId,
        modelId: model.modelId,
        assistantId: this.state.selectedAssistantId,
        promptId: journal.promptId,
      });
      if (!dispatched.attemptId || dispatched.chatId !== chatId) {
        throw new Error('model_send_receipt_invalid');
      }
      journal = { ...journal, attemptId: dispatched.attemptId };
      this.setState({ ...this.state, pendingOperation: journal });
      const sent = await this.recoverSnapshot(
        chatId,
        dispatched.attemptId,
        { epoch: dispatched.attemptId, sequence: 0 },
      );
      await this.applyConfirmedSnapshot(chatId, sent, input.operationId);
      return true;
    } catch (error) {
      if (isModelOperationRejectedError(error)) {
        this.rejectPendingSend();
        return false;
      }
      this.setState({
        ...this.state,
        phase: 'error',
        errorCode: 'model_send_outcome_unknown',
      });
      return false;
    }
  }

  async cancel(): Promise<boolean> {
    const attempt = this.state.attempt;
    if (
      !attempt ||
      !this.state.chatId ||
      !activeAttempt(attempt.state) ||
      this.state.cancelRequested
    ) {
      return false;
    }
    this.setState({
      ...this.state,
      cancelRequested: true,
      attempt: { ...attempt, cancelRequested: true },
    });
    try {
      await this.client.cancel({
        chatId: this.state.chatId,
        attemptId: attempt.attemptId,
      });
      return true;
    } catch {
      this.setState({
        ...this.state,
        phase: 'offline',
        errorCode: 'cancel_unconfirmed',
      });
      return false;
    }
  }

  async resume(): Promise<boolean> {
    if (this.isDisposed()) return false;
    if (this.recoveryPromise) return this.recoveryPromise;
    if (this.state.pendingOperation) {
      this.recoveryPromise = this.resolvePendingOperation().finally(() => {
        this.recoveryPromise = null;
      });
      return this.recoveryPromise;
    }
    const attempt = this.state.attempt;
    if (!attempt || !this.state.chatId) {
      await this.start();
      return this.state.phase === 'ready';
    }
    if (!activeAttempt(attempt.state)) {
      this.setState({ ...this.state, phase: 'ready', errorCode: null });
      return true;
    }
    return this.recoverCurrent();
  }

  async dispose(): Promise<void> {
    if (this.isDisposed()) return;
    this.generation += 1;
    this.pollAbort?.abort();
    this.pollAbort = null;
    await this.closeSubscription();
    this.setState({ ...this.state, phase: 'disposed' });
    this.listeners.clear();
  }

  private async resolvePendingOperation(): Promise<boolean> {
    const journal = this.state.pendingOperation;
    if (!journal) return false;
    this.generation += 1;
    const pollAbort = new AbortController();
    this.pollAbort = pollAbort;
    await this.closeSubscription();
    this.setState({ ...this.state, phase: 'recovering', errorCode: null });
    try {
      if (journal.phase === 'prompt') {
        for (const chunk of journal.promptChunks) {
          const resolved = await this.resolveOperationWithPolling(
            chunk.operationId,
            pollAbort.signal,
          );
          if (resolved.state === 'in_progress') {
            this.setState({
              ...this.state,
              phase: 'error',
              errorCode: 'model_operation_in_progress',
            });
            return false;
          }
          if (resolved.state === 'outcome_unknown' || resolved.state === 'expired') {
            this.setState({
              ...this.state,
              phase: 'error',
              errorCode: 'model_operation_outcome_unknown',
            });
            return false;
          }
          if (resolved.state === 'rejected') {
            this.rejectPendingSend();
            return false;
          }
        }
        this.setState({
          ...this.state,
          phase: 'ready',
          pendingOperation: null,
          errorCode: null,
        });
        return true;
      }

      let chatId = journal.chatId;
      if (!chatId && journal.createOperationId) {
        const resolution = await this.resolveOperationWithPolling(
          journal.createOperationId,
          pollAbort.signal,
        );
        if (
          operationSucceeded(resolution) &&
          resolution.resultRef?.kind === 'model_chat'
        ) {
          chatId = resolution.resultRef.id;
          this.setState({
            ...this.state,
            chatId,
            pendingOperation: { ...journal, chatId },
          });
          this.setState({
            ...this.state,
            phase: 'ready',
            pendingOperation: null,
            errorCode: null,
          });
          return true;
        }
        return this.handleUnresolvedOperation(resolution);
      }

      if (!chatId) throw new Error('model_chat_missing');
      let attemptId = journal.attemptId;
      if (!attemptId) {
        const resolution = await this.resolveOperationWithPolling(
          journal.operationId,
          pollAbort.signal,
        );
        if (
          operationSucceeded(resolution) &&
          resolution.resultRef?.kind === 'model_attempt'
        ) {
          attemptId = resolution.resultRef.id;
          this.setState({
            ...this.state,
            pendingOperation: { ...journal, attemptId },
          });
        } else {
          return this.handleUnresolvedOperation(resolution);
        }
      }
      const recovered = await this.recoverSnapshot(
        chatId,
        attemptId,
        this.state.attempt?.attemptId === attemptId
          ? this.state.attempt.cursor
          : { epoch: attemptId, sequence: 0 },
      );
      await this.applyConfirmedSnapshot(chatId, recovered, journal.operationId);
      return true;
    } catch {
      if (!this.isDisposed()) {
        this.setState({
          ...this.state,
          phase: 'offline',
          errorCode: 'model_recovery_failed',
        });
      }
      return false;
    } finally {
      if (this.pollAbort === pollAbort) this.pollAbort = null;
    }
  }

  private async handleUnresolvedOperation(
    resolution: ModelOperationResolution,
  ): Promise<boolean> {
    if (resolution.state === 'not_seen') {
      this.setState({
        ...this.state,
        phase: 'ready',
        pendingOperation: null,
        errorCode: null,
      });
      return true;
    }
    if (resolution.state === 'rejected') {
      this.rejectPendingSend();
      return false;
    }
    this.setState({
      ...this.state,
      phase: 'error',
      errorCode:
        resolution.state === 'in_progress'
          ? 'model_operation_in_progress'
          : 'model_operation_outcome_unknown',
    });
    return false;
  }

  private async resolveOperationWithPolling(
    operationId: string,
    signal: AbortSignal,
  ): Promise<ModelOperationResolution> {
    signal.throwIfAborted();
    let resolution = await this.client.resolveOperation({ operationId });
    for (const delayMs of this.pollDelaysMs) {
      if (resolution.state !== 'in_progress') return resolution;
      signal.throwIfAborted();
      await this.sleep(delayMs, signal);
      signal.throwIfAborted();
      if (this.isDisposed()) throw new Error('model_controller_disposed');
      resolution = await this.client.resolveOperation({ operationId });
    }
    return resolution;
  }

  private async recoverSnapshot(
    chatId: string,
    attemptId: string,
    cursor: ModelCursor,
  ): Promise<ModelRecoverySnapshot> {
    const recovered = validateRecoverySnapshot(
      await this.client.recover({ chatId, attemptId, cursor }),
    );
    if (
      !recovered ||
      recovered.chatId !== chatId ||
      recovered.attempt.attemptId !== attemptId
    ) {
      throw new Error('model_recovery_invalid');
    }
    return recovered;
  }

  private async applyConfirmedSnapshot(
    chatId: string,
    recovered: ModelRecoverySnapshot,
    operationId: string,
  ): Promise<void> {
    this.setState({
      ...this.state,
      phase: activeAttempt(recovered.attempt.state) ? 'streaming' : 'ready',
      chatId,
      messages: recovered.messages,
      attempt: recovered.attempt,
      cancelRequested: recovered.attempt.cancelRequested,
      errorCode: recovered.attempt.errorCode,
      pendingOperation: null,
      confirmedSendOperationId: operationId,
    });
    if (activeAttempt(recovered.attempt.state)) {
      await this.openStream(chatId, recovered.attempt);
    }
  }

  private async openStream(chatId: string, attempt: ModelAttemptView): Promise<void> {
    const generation = ++this.generation;
    await this.closeSubscription();
    try {
      const subscription = await this.client.stream({
        chatId,
        attemptId: attempt.attemptId,
        cursor: attempt.cursor,
        onEvent: (event) => this.handleEvent(generation, event),
        onDisconnect: () => this.handleDisconnect(generation),
      });
      if (generation !== this.generation || this.isDisposed()) {
        await subscription.close();
        return;
      }
      this.subscription = subscription;
    } catch {
      if (generation === this.generation && !this.isDisposed()) {
        this.setState({ ...this.state, phase: 'offline', errorCode: 'model_stream_offline' });
      }
    }
  }

  private handleEvent(generation: number, event: ModelStreamEvent): void {
    const attempt = this.state.attempt;
    if (
      generation !== this.generation ||
      this.isDisposed() ||
      !attempt ||
      event.attemptId !== attempt.attemptId ||
      !isModelCursor(event.cursor)
    ) {
      return;
    }
    if (event.cursor.epoch !== attempt.cursor.epoch) {
      void this.recoverCurrent();
      return;
    }
    if (event.cursor.sequence <= attempt.cursor.sequence) return;
    if (event.cursor.sequence !== attempt.cursor.sequence + 1) {
      void this.recoverCurrent();
      return;
    }
    const cursor = nextCursor(attempt.cursor, event.cursor.sequence);
    if (event.type === 'text_delta' || event.type === 'reasoning_delta') {
      if (typeof event.delta !== 'string' || event.delta.length > 200_000) {
        void this.recoverCurrent();
        return;
      }
      const field = event.type === 'text_delta' ? 'content' : 'reasoning';
      const exists = this.state.messages.some(
        (message) => message.role === 'assistant' && message.attemptId === attempt.attemptId,
      );
      if (!exists) {
        void this.recoverCurrent();
        return;
      }
      const messages = this.state.messages.map((message) =>
        message.role === 'assistant' && message.attemptId === attempt.attemptId
          ? { ...message, [field]: message[field] + event.delta }
          : message,
      );
      this.setState({
        ...this.state,
        messages,
        attempt: { ...attempt, cursor },
      });
      return;
    }
    if (event.type === 'usage') {
      this.setState({
        ...this.state,
        attempt: { ...attempt, cursor, usage: event.usage },
      });
      return;
    }
    const terminal = !activeAttempt(event.state);
    this.setState({
      ...this.state,
      phase: terminal ? 'ready' : 'streaming',
      attempt: {
        ...attempt,
        cursor,
        state: event.state,
        usage: event.usage,
        errorCode: event.errorCode,
      },
      errorCode: event.errorCode,
      cancelRequested: false,
    });
    if (terminal) void this.closeSubscription();
  }

  private handleDisconnect(generation: number): void {
    if (generation !== this.generation || this.isDisposed()) return;
    this.subscription = null;
    this.setState({
      ...this.state,
      phase: 'offline',
      errorCode: 'model_stream_offline',
    });
  }

  private recoverCurrent(): Promise<boolean> {
    if (this.recoveryPromise) return this.recoveryPromise;
    const attempt = this.state.attempt;
    const chatId = this.state.chatId;
    if (!attempt || !chatId) return Promise.resolve(false);
    const priorCursor = attempt.cursor;
    this.recoveryPromise = (async () => {
      this.generation += 1;
      await this.closeSubscription();
      this.setState({ ...this.state, phase: 'recovering', errorCode: null });
      try {
        const recovered = await this.recoverSnapshot(
          chatId,
          attempt.attemptId,
          priorCursor,
        );
        this.setState({
          ...this.state,
          phase: activeAttempt(recovered.attempt.state) ? 'streaming' : 'ready',
          messages: recovered.messages,
          attempt: recovered.attempt,
          cancelRequested: recovered.attempt.cancelRequested,
          errorCode: recovered.attempt.errorCode,
          recoveredFromCursor: priorCursor,
        });
        if (activeAttempt(recovered.attempt.state)) {
          await this.openStream(chatId, recovered.attempt);
        }
        return true;
      } catch {
        if (!this.isDisposed()) {
          this.setState({ ...this.state, phase: 'offline', errorCode: 'model_recovery_failed' });
        }
        return false;
      } finally {
        this.recoveryPromise = null;
      }
    })();
    return this.recoveryPromise;
  }

  private selectableModel(key: string): PublicModelOption | null {
    const model = this.state.catalog.models.find((entry) => entry.key === key);
    if (!model || !model.available || model.streaming !== 'supported') return null;
    return model;
  }

  private hasActiveAttempt(): boolean {
    return Boolean(this.state.attempt && activeAttempt(this.state.attempt.state));
  }

  private setError(code: string): void {
    this.setState({ ...this.state, phase: 'error', errorCode: code });
  }

  private rejectPendingSend(): void {
    this.setState({
      ...this.state,
      phase: 'ready',
      errorCode: 'model_send_rejected',
      pendingOperation: null,
      confirmedSendOperationId: null,
    });
  }

  private async closeSubscription(): Promise<void> {
    const subscription = this.subscription;
    this.subscription = null;
    if (subscription) await subscription.close();
  }

  private setState(next: MobileModelState): void {
    if (this.isDisposed()) return;
    this.state = Object.freeze({ ...next });
    for (const listener of [...this.listeners]) listener(this.state);
  }

  private isDisposed(): boolean {
    return this.state.phase === 'disposed';
  }
}

function sleepWithSignal(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('model_poll_aborted'));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(signal.reason ?? new Error('model_poll_aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
