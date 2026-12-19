import {
  attachmentBlockCode as attachmentGuard,
  interruptBlockCode,
  isPendingOperationPhase,
  isActiveVoicePhase,
  localMutationBlock as localMutationGuard,
  modelOverride as modelOverrideGuard,
  permissionOverride as permissionOverrideGuard,
  sendBlockCode,
  UNCERTAIN_RECEIPT_CODES,
  voiceBlockCode as voiceBlockGuard,
} from './composerGuards';
import {
  ComposerAttachmentRuntime,
  ComposerVoiceRuntime,
} from './composerInputActions';
import {
  isSafeErrorCode,
  isSafeOpaqueId,
  validateCancelReceipt,
  validateComposerSnapshot,
  validateOperationReceipt,
} from './composerValidation';
import {
  INITIAL_COMPOSER_STATE,
  type ComposerAttachmentKind,
  type ComposerCancelReceipt,
  type ComposerConnectionState,
  type ComposerControllerOptions,
  type ComposerErrorCode,
  type ComposerGatewayClient,
  type ComposerOperationReceipt,
  type ComposerPhase,
  type ComposerPlatformAdapter,
  type ComposerSnapshot,
  type ComposerState,
  type ComposerVoiceView,
  type PickedComposerAttachment,
} from './types';

export { mergeVoiceTranscriptIntoDraft } from './composerGuards';

export class ComposerController {
  private readonly client: ComposerGatewayClient;
  private readonly platform: ComposerPlatformAdapter;
  private readonly sessionId: string;
  private readonly operationIdFactory: () => string;
  private readonly localIdFactory: () => string;
  private readonly listeners = new Set<(state: ComposerState) => void>();
  private readonly unknownOperationIds = new Set<string>();
  private readonly attachmentRuntime: ComposerAttachmentRuntime;
  private readonly voiceRuntime: ComposerVoiceRuntime;
  private state: ComposerState = INITIAL_COMPOSER_STATE;
  private connection: ComposerConnectionState;
  private operationRun = 0;
  private localCounter = 0;
  private operationCounter = 0;
  private disposed = false;

  constructor(
    client: ComposerGatewayClient,
    platform: ComposerPlatformAdapter,
    sessionId: string,
    options: ComposerControllerOptions = {},
  ) {
    if (!isSafeOpaqueId(sessionId)) throw new TypeError('invalid_composer_session_id');
    this.client = client;
    this.platform = platform;
    this.sessionId = sessionId;
    this.connection = options.connection ?? 'ready';
    this.operationIdFactory =
      options.createOperationId ??
      (() => `mobile-op-${Date.now().toString(36)}-${++this.operationCounter}`);
    this.localIdFactory =
      options.createLocalId ??
      (() => `local-${Date.now().toString(36)}-${++this.localCounter}`);

    this.attachmentRuntime = new ComposerAttachmentRuntime({
      client: this.client,
      platform: this.platform,
      sessionId: this.sessionId,
      getState: () => this.state,
      setState: (next) => this.setState(next),
      setError: (errorCode) => this.setError(errorCode),
      block: (kind) => this.attachmentBlockCode(kind),
      localMutationBlock: () => this.localMutationBlock(),
      nextLocalId: () => this.nextLocalId(),
      isDisposed: () => this.disposed,
    });
    this.voiceRuntime = new ComposerVoiceRuntime({
      client: this.client,
      platform: this.platform,
      sessionId: this.sessionId,
      getState: () => this.state,
      setState: (next) => this.setState(next),
      block: () => this.voiceBlockCode(),
      nextOperationId: () => this.nextOperationId(),
      isDisposed: () => this.disposed,
    });
  }

  getState(): ComposerState {
    return this.state;
  }

  subscribe(listener: (state: ComposerState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.disposed) return;
    this.setState({
      ...this.state,
      phase: this.connection === 'offline' ? 'offline' : 'loading',
      errorCode: null,
    });
    const loaded = await this.loadSnapshot();
    if (this.disposed) return;
    if (!loaded) {
      this.setState({
        ...this.state,
        phase: this.connection === 'offline' ? 'offline' : 'error',
      });
      return;
    }
    this.setState({ ...this.state, phase: this.phaseForConnection(), errorCode: null });
  }

  async refreshSession(): Promise<boolean> {
    if (this.disposed) return false;
    const loaded = await this.loadSnapshot();
    if (!loaded || this.disposed) return false;
    const resetInterrupt =
      this.state.operation.kind === 'interrupt' &&
      this.state.operation.state === 'accepted' &&
      this.state.snapshot?.sessionState !== 'running';
    this.setState({
      ...this.state,
      phase: this.phaseForConnection(),
      operation: resetInterrupt
        ? { kind: null, operationId: null, state: 'idle', errorCode: null }
        : this.state.operation,
      errorCode:
        this.state.errorCode === 'offline_no_queue' || this.state.errorCode === 'snapshot_invalid'
          ? null
          : this.state.errorCode,
    });
    return true;
  }

  setConnectionState(connection: ComposerConnectionState): void {
    if (this.disposed || connection === this.connection) return;
    this.connection = connection;
    const losingTransport = connection === 'offline' || connection === 'error';
    const pending = isPendingOperationPhase(this.state.operation.state);
    const run = this.operationRun;
    let voice: ComposerVoiceView = this.state.voice;
    if (losingTransport) {
      const lostVoice = this.voiceRuntime.onConnectionLost();
      if (lostVoice) voice = lostVoice;
    }
    const phase = this.phaseForConnection();
    if (losingTransport && pending) {
      this.markUnknown(run, 'operation_outcome_unknown', { phase, voice });
      return;
    }
    this.setState({
      ...this.state,
      phase,
      voice,
      errorCode:
        connection === 'ready' && this.state.errorCode === 'offline_no_queue'
          ? null
          : this.state.errorCode,
    });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.operationRun += 1;
    this.attachmentRuntime.dispose();
    this.voiceRuntime.dispose();
    try {
      this.client.dispose?.();
    } catch {
      // Disposal is best effort; the controller is already terminal.
    }
    this.disposed = true;
    this.state = Object.freeze({ ...this.state, phase: 'disposed' });
    for (const listener of [...this.listeners]) listener(this.state);
    this.listeners.clear();
  }

  setDraft(text: string): boolean {
    if (this.disposed || typeof text !== 'string') return false;
    const block = this.localMutationBlock();
    if (block) {
      this.setError(block);
      return false;
    }
    const maxLength = this.state.snapshot?.limits.maxTextLength ?? 32_000;
    if (text.length > maxLength) {
      this.setError('draft_too_long');
      return false;
    }
    this.setState({
      ...this.state,
      draft: text,
      errorCode: this.state.errorCode === 'draft_too_long' ? null : this.state.errorCode,
    });
    return true;
  }

  selectModel(modelId: string): boolean {
    if (this.disposed) return false;
    const block = this.localMutationBlock();
    if (block) {
      this.setError(block);
      return false;
    }
    const snapshot = this.state.snapshot;
    if (!snapshot || snapshot.capabilities.modelSelection !== 'supported') return false;
    if (!snapshot.models.some((entry) => entry.id === modelId && entry.available)) return false;
    this.setState({ ...this.state, selectedModelId: modelId, errorCode: null });
    return true;
  }

  selectPermission(permissionId: string): boolean {
    if (this.disposed) return false;
    const block = this.localMutationBlock();
    if (block) {
      this.setError(block);
      return false;
    }
    const snapshot = this.state.snapshot;
    if (!snapshot || snapshot.capabilities.permissionSelection !== 'supported') return false;
    if (!snapshot.permissions.some((entry) => entry.id === permissionId)) return false;
    this.setState({ ...this.state, selectedPermissionId: permissionId, errorCode: null });
    return true;
  }

  async send(): Promise<boolean> {
    if (this.disposed) return false;
    const block = this.sendBlockCode();
    if (block) {
      this.setError(block);
      return false;
    }
    const snapshot = this.state.snapshot!;
    if (this.state.attachments.some((entry) => entry.uploadState !== 'ready')) {
      this.setError('attachment_not_ready');
      return false;
    }
    const ready = this.state.attachments.filter((entry) => entry.uploadState === 'ready');
    if (!this.state.draft.trim() && ready.length === 0) {
      this.setError('empty_draft');
      return false;
    }
    const attachmentIds: string[] = [];
    for (const entry of ready) {
      if (
        snapshot.capabilities.attachments !== 'supported' ||
        !entry.attachmentId ||
        !isSafeOpaqueId(entry.attachmentId)
      ) {
        this.setError('attachment_not_ready');
        return false;
      }
      attachmentIds.push(entry.attachmentId);
    }
    const operationId = this.nextOperationId();
    if (!operationId) {
      this.setError('operation_receipt_invalid');
      return false;
    }
    const run = ++this.operationRun;
    const input = {
      operationId,
      sessionId: this.sessionId,
      text: this.state.draft,
      attachmentIds,
      modelId: this.modelOverride(snapshot),
      permissionId: this.permissionOverride(snapshot),
    };
    this.beginOperation('send', operationId);
    let raw: ComposerOperationReceipt;
    try {
      const pending = this.client.send(input);
      this.markAwaitingReceipt(run, operationId);
      raw = await pending;
    } catch {
      this.markUnknown(run, 'operation_outcome_unknown');
      return false;
    }
    if (!this.isCurrentOperation(run, operationId)) return false;
    const receipt = validateOperationReceipt(raw, { operationId });
    if (!receipt) {
      this.markUnknown(run, 'operation_receipt_invalid');
      return false;
    }
    return this.applySendReceipt(run, operationId, receipt);
  }

  async interrupt(): Promise<boolean> {
    if (this.disposed) return false;
    const block = this.interruptBlockCode();
    if (block) {
      this.setError(block);
      return false;
    }
    const operationId = this.nextOperationId();
    if (!operationId) {
      this.setError('operation_receipt_invalid');
      return false;
    }
    const run = ++this.operationRun;
    this.beginOperation('interrupt', operationId);
    let raw: ComposerOperationReceipt;
    try {
      const pending = this.client.interrupt({ operationId, sessionId: this.sessionId });
      this.markAwaitingReceipt(run, operationId);
      raw = await pending;
    } catch {
      this.markUnknown(run, 'operation_outcome_unknown');
      return false;
    }
    if (!this.isCurrentOperation(run, operationId)) return false;
    const receipt = validateOperationReceipt(raw, { operationId });
    if (!receipt) {
      this.markUnknown(run, 'operation_receipt_invalid');
      return false;
    }
    return this.applyInterruptReceipt(run, operationId, receipt);
  }

  async cancelPendingOperation(): Promise<boolean> {
    if (this.disposed) return false;
    const snapshot = this.state.snapshot;
    if (!snapshot || snapshot.capabilities.cancelPending !== 'supported') {
      this.setError(
        snapshot?.capabilities.cancelPending === 'unknown'
          ? 'capability_unknown'
          : 'cancel_unsupported',
      );
      return false;
    }
    const operation = this.state.operation;
    if (!operation.kind || !operation.operationId || !isPendingOperationPhase(operation.state)) {
      this.setError('cancel_not_allowed');
      return false;
    }
    const run = this.operationRun;
    let raw: ComposerCancelReceipt;
    try {
      raw = await this.client.cancelPending({
        operationId: operation.operationId,
        sessionId: this.sessionId,
        kind: operation.kind,
      });
    } catch {
      if (
        this.isCurrentOperation(run, operation.operationId) &&
        isPendingOperationPhase(this.state.operation.state)
      ) {
        this.markUnknown(run, 'operation_outcome_unknown');
      }
      return false;
    }
    if (
      !this.isCurrentOperation(run, operation.operationId) ||
      !isPendingOperationPhase(this.state.operation.state)
    ) {
      return false;
    }
    const receipt = validateCancelReceipt(raw, { operationId: operation.operationId });
    if (!receipt) {
      if (isPendingOperationPhase(this.state.operation.state)) {
        this.markUnknown(run, 'operation_outcome_unknown');
      }
      return false;
    }
    if (receipt.state === 'canceled') {
      this.operationRun += 1;
      this.setState({
        ...this.state,
        operation: { ...operation, state: 'canceled', errorCode: null },
        errorCode: null,
        noticeCode: null,
      });
      return true;
    }
    if (receipt.state === 'not_cancelable') {
      this.setState({ ...this.state, errorCode: 'cancel_not_allowed' });
      return false;
    }
    this.markUnknown(run, 'operation_outcome_unknown');
    return false;
  }

  pickAttachments(kind?: ComposerAttachmentKind): Promise<boolean> {
    return this.attachmentRuntime.pickAttachments(kind);
  }

  importSharedAttachments(): Promise<boolean> {
    return this.attachmentRuntime.importSharedAttachments();
  }

  attachPickedAttachments(picked: readonly PickedComposerAttachment[]): Promise<boolean> {
    return this.attachmentRuntime.attachPickedAttachments(picked);
  }

  cancelAttachmentUpload(uploadId: string): boolean {
    return this.attachmentRuntime.cancelUpload(uploadId);
  }

  removeAttachment(uploadId: string): boolean {
    return this.attachmentRuntime.removeAttachment(uploadId);
  }

  shareAttachment(uploadId: string): Promise<boolean> {
    return this.attachmentRuntime.shareAttachment(uploadId);
  }

  startVoice(): Promise<boolean> {
    return this.voiceRuntime.startVoice();
  }

  stopVoice(): Promise<boolean> {
    return this.voiceRuntime.stopVoice();
  }

  cancelVoice(): boolean {
    return this.voiceRuntime.cancelVoice();
  }

  dismissVoice(): boolean {
    return this.voiceRuntime.dismissVoice();
  }

  dismissNotice(): boolean {
    if (this.disposed || isActiveVoicePhase(this.state.voice.status)) return false;
    const clearVoice =
      this.state.voice.status === 'canceled' ||
      this.state.voice.status === 'rejected' ||
      this.state.voice.status === 'error' ||
      this.state.voice.status === 'outcome_unknown';
    this.setState({
      ...this.state,
      noticeCode: null,
      voice: clearVoice ? { status: 'idle', errorCode: null } : this.state.voice,
      errorCode: this.state.unknownOperationIds.length > 0 ? this.state.errorCode : null,
    });
    return true;
  }

  private async loadSnapshot(): Promise<boolean> {
    let raw: unknown;
    try {
      raw = await this.client.loadSnapshot(this.sessionId);
    } catch {
      if (!this.disposed) this.invalidateSnapshot();
      return false;
    }
    if (this.disposed) return false;
    const snapshot = validateComposerSnapshot(raw);
    if (!snapshot || snapshot.sessionId !== this.sessionId) {
      this.invalidateSnapshot();
      return false;
    }
    const models = snapshot.models;
    const permissions = snapshot.permissions;
    const currentModel =
      this.state.selectedModelId &&
      models.some((model) => model.id === this.state.selectedModelId && model.available)
        ? this.state.selectedModelId
        : snapshot.capabilities.modelSelection === 'supported' &&
            models.some((model) => model.id === snapshot.modelId && model.available)
          ? snapshot.modelId
          : null;
    const currentPermission =
      this.state.selectedPermissionId &&
      permissions.some((entry) => entry.id === this.state.selectedPermissionId)
        ? this.state.selectedPermissionId
        : snapshot.capabilities.permissionSelection === 'supported' &&
            permissions.some((entry) => entry.id === snapshot.permissionId)
          ? snapshot.permissionId
          : null;
    this.setState({
      ...this.state,
      snapshot,
      selectedModelId: currentModel,
      selectedPermissionId: currentPermission,
      errorCode: this.unknownOperationIds.size > 0 ? this.state.errorCode : null,
    });
    return true;
  }

  private invalidateSnapshot(): void {
    if (this.disposed) return;
    this.setState({
      ...this.state,
      snapshot: null,
      selectedModelId: null,
      selectedPermissionId: null,
      phase: this.connection === 'offline' ? 'offline' : 'error',
      errorCode: 'snapshot_invalid',
    });
  }

  private applySendReceipt(
    run: number,
    operationId: string,
    receipt: ComposerOperationReceipt,
  ): boolean {
    if (!this.isCurrentOperation(run, operationId)) return false;
    if (receipt.state === 'outcome_unknown' || this.isUncertainRejected(receipt)) {
      this.markUnknown(run, 'operation_outcome_unknown');
      return false;
    }
    if (receipt.state === 'rejected') {
      const errorCode = this.rejectedErrorCode('send', receipt.errorCode);
      this.setState({
        ...this.state,
        operation: { kind: 'send', operationId, state: 'rejected', errorCode },
        errorCode,
        noticeCode: null,
      });
      return false;
    }
    const snapshot = this.state.snapshot;
    if (!snapshot) {
      this.markUnknown(run, 'operation_receipt_invalid');
      return false;
    }
    this.setState({
      ...this.state,
      snapshot: Object.freeze({
        ...snapshot,
        sessionState: receipt.state === 'accepted' ? 'running' : 'idle',
      }),
      draft: '',
      attachments: Object.freeze([]),
      operation: { kind: 'send', operationId, state: receipt.state, errorCode: null },
      errorCode: null,
      noticeCode: null,
    });
    return true;
  }

  private applyInterruptReceipt(
    run: number,
    operationId: string,
    receipt: ComposerOperationReceipt,
  ): boolean {
    if (!this.isCurrentOperation(run, operationId)) return false;
    if (receipt.state === 'outcome_unknown' || this.isUncertainRejected(receipt)) {
      this.markUnknown(run, 'operation_outcome_unknown');
      return false;
    }
    if (receipt.state === 'rejected') {
      const errorCode = this.rejectedErrorCode('interrupt', receipt.errorCode);
      this.setState({
        ...this.state,
        operation: { kind: 'interrupt', operationId, state: 'rejected', errorCode },
        errorCode,
        noticeCode: null,
      });
      return false;
    }
    const snapshot = this.state.snapshot;
    const nextSnapshot =
      receipt.state === 'completed' && snapshot
        ? Object.freeze({ ...snapshot, sessionState: 'idle' as const })
        : snapshot;
    this.setState({
      ...this.state,
      snapshot: nextSnapshot,
      operation: { kind: 'interrupt', operationId, state: receipt.state, errorCode: null },
      errorCode: null,
      noticeCode: null,
    });
    return true;
  }

  private markUnknown(
    run: number,
    errorCode: ComposerErrorCode,
    overrides: { readonly phase?: ComposerPhase; readonly voice?: ComposerVoiceView } = {},
  ): void {
    if (this.disposed || run !== this.operationRun) return;
    const operationId = this.state.operation.operationId;
    if (operationId) this.unknownOperationIds.add(operationId);
    this.operationRun += 1;
    this.setState({
      ...this.state,
      ...(overrides.phase ? { phase: overrides.phase } : {}),
      ...(overrides.voice ? { voice: overrides.voice } : {}),
      operation: { ...this.state.operation, state: 'outcome_unknown', errorCode },
      errorCode,
      noticeCode: null,
      unknownOperationIds: [...this.unknownOperationIds],
    });
  }

  private beginOperation(kind: 'send' | 'interrupt', operationId: string): void {
    this.setState({
      ...this.state,
      operation: { kind, operationId, state: 'submitting', errorCode: null },
      errorCode: null,
      noticeCode: null,
    });
  }

  private markAwaitingReceipt(run: number, operationId: string): void {
    if (!this.isCurrentOperation(run, operationId)) return;
    this.setState({
      ...this.state,
      operation: { ...this.state.operation, state: 'awaiting_receipt' },
    });
  }

  private isCurrentOperation(run: number, operationId: string): boolean {
    return (
      !this.disposed &&
      run === this.operationRun &&
      this.state.operation.operationId === operationId
    );
  }

  private isUncertainRejected(receipt: ComposerOperationReceipt): boolean {
    return (
      receipt.state === 'rejected' &&
      receipt.errorCode !== null &&
      UNCERTAIN_RECEIPT_CODES.has(receipt.errorCode)
    );
  }

  private rejectedErrorCode(
    kind: 'send' | 'interrupt',
    rawCode: string | null,
  ): ComposerErrorCode {
    const code = rawCode?.toLocaleLowerCase();
    if (code === 'session_busy') return 'session_running';
    if (code === 'provider_unsupported' || code === 'unsupported_capability') {
      return kind === 'send' ? 'send_unsupported' : 'interrupt_unsupported';
    }
    if (!code || !isSafeErrorCode(code)) {
      return kind === 'send' ? 'send_rejected' : 'interrupt_rejected';
    }
    return kind === 'send' ? 'send_rejected' : 'interrupt_rejected';
  }

  private sendBlockCode(): ComposerErrorCode | null {
    return sendBlockCode(this.state, this.connection);
  }

  private interruptBlockCode(): ComposerErrorCode | null {
    return interruptBlockCode(this.state, this.connection);
  }

  private localMutationBlock(): ComposerErrorCode | null {
    return localMutationGuard(this.state);
  }

  private attachmentBlockCode(kind?: ComposerAttachmentKind): ComposerErrorCode | null {
    return attachmentGuard(this.state, this.connection, kind);
  }

  private voiceBlockCode(): ComposerErrorCode | null {
    return voiceBlockGuard(this.state, this.connection);
  }

  private modelOverride(snapshot: ComposerSnapshot): string | null {
    return modelOverrideGuard(this.state, snapshot);
  }

  private permissionOverride(snapshot: ComposerSnapshot): string | null {
    return permissionOverrideGuard(this.state, snapshot);
  }

  private nextOperationId(): string | null {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const candidate = this.operationIdFactory();
      if (isSafeOpaqueId(candidate)) return candidate;
    }
    return null;
  }

  private nextLocalId(): string {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const candidate = this.localIdFactory();
      if (
        isSafeOpaqueId(candidate) &&
        !this.state.attachments.some((entry) => entry.uploadId === candidate)
      ) {
        return candidate;
      }
    }
    return `local-${Date.now().toString(36)}-${++this.localCounter}`;
  }

  private setError(errorCode: ComposerErrorCode): void {
    if (this.disposed) return;
    this.setState({ ...this.state, errorCode });
  }

  private phaseForConnection(): ComposerPhase {
    if (this.connection === 'offline') return 'offline';
    if (this.connection === 'loading') return 'loading';
    if (this.connection === 'error') return 'error';
    return this.state.snapshot ? 'ready' : 'loading';
  }

  private setState(next: ComposerState): void {
    if (this.disposed) return;
    this.state = Object.freeze({
      ...next,
      attachments: Object.freeze([...next.attachments]),
      operation: Object.freeze({ ...next.operation }),
      voice: Object.freeze({ ...next.voice }),
      unknownOperationIds: Object.freeze([...next.unknownOperationIds]),
    });
    for (const listener of [...this.listeners]) listener(this.state);
  }
}
