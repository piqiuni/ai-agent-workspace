import {
  isModelCursor,
  validatePublicModelCatalog,
  validateRecoverySnapshot,
} from './modelValidation';
import { MOBILE_MODEL_PROMPT_MAX_CHARS } from './modelChunks';
import {
  EMPTY_MODEL_CATALOG,
  INITIAL_MOBILE_MODEL_STATE,
  type MobileModelGatewayClient,
  type MobileModelMessage,
  type MobileModelPendingOperation,
  type MobileModelState,
  type ModelAttemptView,
  type ModelRecoverySnapshot,
  type ModelStreamEvent,
  type ModelStreamSubscription,
  type PublicModelOption,
} from './types';
import { isMobileOperationId } from '../../shared/mobileOperationIds';
import type { ModelPendingRecoveryJournal } from '../recovery/modelPendingJournal';
import { isModelOperationRejectedError } from './modelOperationErrors';
import { catalogStartErrorCode } from './modelCatalogErrors';
import {
  activeAttempt,
  createPendingOperation,
  journalBeginFailure,
  nextCursor,
  operationSucceeded,
  resolveModelOperationStatus,
  sleepWithSignal,
} from './modelPendingState';

const DEFAULT_OPERATION_POLL_DELAYS_MS = Object.freeze([250, 500, 1_000, 2_000]);

export interface MobileModelControllerOptions {
  readonly pollDelaysMs?: readonly number[];
  readonly sleep?: (delayMs: number, signal: AbortSignal) => Promise<void>;
  readonly pendingJournal?: ModelPendingRecoveryJournal;
}

export class MobileModelController {
  private readonly client: MobileModelGatewayClient;
  private readonly listeners = new Set<(state: MobileModelState) => void>();
  private state: MobileModelState = INITIAL_MOBILE_MODEL_STATE;
  private generation = 0;
  private subscription: ModelStreamSubscription | null = null;
  private recoveryPromise: Promise<boolean> | null = null;
  private pollAbort: AbortController | null = null;
  private disposing = false;
  private sendInFlight = false;
  private readonly pollDelaysMs: readonly number[];
  private readonly sleep: (delayMs: number, signal: AbortSignal) => Promise<void>;
  private readonly pendingJournal: ModelPendingRecoveryJournal | undefined;
  private journalHealthy = true;

  constructor(client: MobileModelGatewayClient, options: MobileModelControllerOptions = {}) {
    this.client = client;
    this.pollDelaysMs = options.pollDelaysMs ?? DEFAULT_OPERATION_POLL_DELAYS_MS;
    this.sleep = options.sleep ?? sleepWithSignal;
    this.pendingJournal = options.pendingJournal;
  }

  getState(): MobileModelState {
    return this.state;
  }

  subscribe(listener: (state: MobileModelState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.isStopping()) return;
    this.setState({ ...this.state, phase: 'loading', errorCode: null });
    let restoredPending: MobileModelPendingOperation | null = null;
    if (this.pendingJournal) {
      try {
        restoredPending = await this.pendingJournal.loadPending();
      } catch {
        this.failJournal();
        return;
      }
      if (this.isStopping()) return;
    }
    try {
      const catalog = validatePublicModelCatalog(await this.client.getCatalog());
      if (!catalog) {
        if (restoredPending) {
          this.setState({
            ...this.state,
            phase: 'error',
            errorCode: 'model_send_outcome_unknown',
            pendingOperation: restoredPending,
          });
        } else {
          this.setError('model_catalog_invalid');
        }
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
        phase: restoredPending ? 'error' : 'ready',
        catalog,
        selectedModelKey: assistantDefault?.key ?? firstSelectable?.key ?? null,
        selectedAssistantId: firstAssistant?.id ?? null,
        errorCode: restoredPending ? 'model_send_outcome_unknown' : null,
        pendingOperation: restoredPending,
      });
    } catch (error) {
      this.setState({
        ...this.state,
        phase: 'error',
        errorCode: restoredPending
          ? 'model_send_outcome_unknown'
          : catalogStartErrorCode(error),
        pendingOperation: restoredPending,
      });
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
    if (this.isStopping() || this.sendInFlight) return false;
    if (!this.journalHealthy) {
      this.setError('model_operation_journal_unavailable');
      return false;
    }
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
    this.sendInFlight = true;
    try {
      return await this.sendLocked(input, model);
    } finally {
      this.sendInFlight = false;
    }
  }

  private async sendLocked(
    input: {
      readonly operationId: string;
      readonly content: string;
    },
    model: PublicModelOption,
  ): Promise<boolean> {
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
    if (this.pendingJournal) {
      try {
        await this.pendingJournal.begin(journal);
      } catch (error) {
        const failure = journalBeginFailure(error);
        if (!failure.healthy) this.journalHealthy = false;
        this.setState({
          ...this.state,
          phase: 'error',
          errorCode: failure.errorCode,
          pendingOperation: null,
        });
        return false;
      }
      if (this.isStopping()) return false;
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
        if (!(await this.updatePending(journal))) return false;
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
        if (!(await this.updatePending(journal))) return false;
        this.setState({ ...this.state, chatId, pendingOperation: journal });
      }
      journal = { ...journal, phase: 'send' };
      if (!(await this.updatePending(journal))) return false;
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
      if (!(await this.updatePending(journal))) return false;
      this.setState({ ...this.state, pendingOperation: journal });
      const sent = await this.recoverSnapshot(
        chatId,
        dispatched.attemptId,
        { epoch: dispatched.attemptId, sequence: 0 },
      );
      return this.applyConfirmedSnapshot(chatId, sent, input.operationId);
    } catch (error) {
      if (isModelOperationRejectedError(error)) {
        await this.rejectPendingSend();
        return false;
      }
      if (!(await this.markPendingUnknown(input.operationId))) return false;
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
    if (this.isStopping() || this.sendInFlight) return false;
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
    if (this.disposing || this.isDisposed()) return;
    this.disposing = true;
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
            await this.rejectPendingSend();
            return false;
          }
        }
        if (!(await this.settlePending(journal.operationId))) return false;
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
          resolution.resultRef?.kind === 'model_chat' &&
          journal.phase === 'create_chat'
        ) {
          chatId = resolution.resultRef.id;
          this.setState({
            ...this.state,
            chatId,
            pendingOperation: { ...journal, chatId },
          });
          if (!(await this.settlePending(journal.operationId))) return false;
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
        attemptId!,
        this.state.attempt?.attemptId === attemptId
          ? this.state.attempt.cursor
          : { epoch: attemptId, sequence: 0 },
      );
      return this.applyConfirmedSnapshot(chatId, recovered, journal.operationId);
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
    resolution: Awaited<ReturnType<MobileModelGatewayClient['resolveOperation']>>,
  ): Promise<boolean> {
    if (resolution.state === 'not_seen') {
      const pending = this.state.pendingOperation;
      if (pending && !(await this.settlePending(pending.operationId))) return false;
      this.setState({
        ...this.state,
        phase: 'ready',
        pendingOperation: null,
        errorCode: null,
      });
      return true;
    }
    if (resolution.state === 'rejected') {
      await this.rejectPendingSend();
      return false;
    }
    const pending = this.state.pendingOperation;
    if (pending && !(await this.markPendingUnknown(pending.operationId))) return false;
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
  ): Promise<Awaited<ReturnType<MobileModelGatewayClient['resolveOperation']>>> {
    signal.throwIfAborted();
    let resolution = await resolveModelOperationStatus(this.client, operationId, signal);
    for (const delayMs of this.pollDelaysMs) {
      if (resolution.state !== 'in_progress') return resolution;
      signal.throwIfAborted();
      await this.sleep(delayMs, signal);
      signal.throwIfAborted();
      if (this.isStopping()) throw new Error('model_controller_disposed');
      resolution = await resolveModelOperationStatus(this.client, operationId, signal);
    }
    return resolution;
  }

  private async recoverSnapshot(
    chatId: string,
    attemptId: string,
    cursor: Parameters<MobileModelGatewayClient['recover']>[0]['cursor'],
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
  ): Promise<boolean> {
    if (!(await this.settlePending(operationId))) return false;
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
    return true;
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

  private async rejectPendingSend(): Promise<void> {
    const pending = this.state.pendingOperation;
    if (pending && !(await this.settlePending(pending.operationId))) return;
    this.setState({
      ...this.state,
      phase: 'ready',
      errorCode: 'model_send_rejected',
      pendingOperation: null,
      confirmedSendOperationId: null,
    });
  }

  private async updatePending(
    operation: MobileModelPendingOperation,
  ): Promise<boolean> {
    if (this.isStopping()) return false;
    if (!this.pendingJournal) return true;
    try {
      await this.pendingJournal.update(operation);
      return !this.isStopping();
    } catch (error) {
      if (error instanceof Error && error.message === 'recovery_journal_superseded') this.setState({ ...this.state, phase: 'error', errorCode: 'model_operation_outcome_unknown' });
      else this.failJournal();
      return false;
    }
  }

  private async markPendingUnknown(operationId: string): Promise<boolean> {
    if (!this.pendingJournal) return true;
    try { await this.pendingJournal.markOutcomeUnknown(operationId); return true; }
    catch { this.failJournal(); return false; }
  }

  private async settlePending(operationId: string): Promise<boolean> {
    if (!this.pendingJournal) return true;
    try { await this.pendingJournal.settle(operationId); return true; }
    catch { this.failJournal(); return false; }
  }

  private failJournal(): void {
    this.journalHealthy = false;
    this.setError('model_operation_journal_unavailable');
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

  private isStopping(): boolean {
    return this.disposing || this.isDisposed();
  }
}
