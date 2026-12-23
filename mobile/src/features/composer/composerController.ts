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
  composerTextError,
  isSafeErrorCode,
  isSafeOpaqueId,
  validateCancelReceipt,
  validateOperationReceipt,
} from './composerValidation';
import { ComposerOperationIdAllocator } from './composerOperationIds';
import { ComposerSnapshotRuntime } from './composerSnapshotRuntime';
import { isMediaRefToken } from './mediaRefToken';
import type { ComposerUnknownWriteGuard } from './unknownWriteGuard';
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

const PERSISTENT_GUARD_UNREADABLE = 'persistent-guard-unreadable';

export class ComposerController {
  private readonly client: ComposerGatewayClient;
  private readonly platform: ComposerPlatformAdapter;
  private readonly sessionId: string;
  private readonly localIdFactory: () => string;
  private readonly listeners = new Set<(state: ComposerState) => void>();
  private readonly unknownOperationIds = new Set<string>();
  private readonly unknownWriteGuard?: ComposerUnknownWriteGuard;
  private readonly operationIds: ComposerOperationIdAllocator;
  private readonly snapshots: ComposerSnapshotRuntime;
  private readonly attachmentRuntime: ComposerAttachmentRuntime;
  private readonly voiceRuntime: ComposerVoiceRuntime;
  private state: ComposerState = INITIAL_COMPOSER_STATE;
  private connection: ComposerConnectionState;
  private operationRun = 0;
  private localCounter = 0;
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
    this.unknownWriteGuard = options.unknownWriteGuard;
    this.connection = options.connection ?? 'ready';
    this.operationIds = new ComposerOperationIdAllocator(options.createOperationId);
    this.localIdFactory =
      options.createLocalId ??
      (() => `local-${Date.now().toString(36)}-${++this.localCounter}`);
    this.snapshots = new ComposerSnapshotRuntime({
      client: this.client,
      sessionId: this.sessionId,
      getState: () => this.state,
      setState: (next) => this.setState(next),
      getConnection: () => this.connection,
      isDisposed: () => this.disposed,
      hasPendingOperation: () => isPendingOperationPhase(this.state.operation.state),
      phaseForConnection: () => this.phaseForConnection(),
    });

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
      isReady: () => this.connection === 'ready',
      isDisposed: () => this.disposed,
      markUploadUnknown: (uploadId, operationId) =>
        this.markUploadUnknown(uploadId, operationId),
    });
    this.voiceRuntime = new ComposerVoiceRuntime({
      client: this.client,
      platform: this.platform,
      sessionId: this.sessionId,
      getState: () => this.state,
      setState: (next) => this.setState(next),
      block: () => this.voiceBlockCode(),
      nextOperationId: () => this.allocateOperationId(),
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
    await this.loadUnknownWriteGuard();
    if (this.disposed) return;
    const outcome = await this.snapshots.load();
    if (this.disposed) return;
    if (outcome === 'stale') return;
    if (outcome === 'failed') {
      this.setState({
        ...this.state,
        phase: this.connection === 'offline' ? 'offline' : 'error',
      });
      return;
    }
    this.setState({
      ...this.state,
      phase: this.phaseForConnection(),
      errorCode: this.state.unknownOperationIds.length > 0 ? this.state.errorCode : null,
    });
  }

  async refreshSession(): Promise<boolean> {
    return this.snapshots.refresh();
  }

  requestRefresh(): Promise<boolean> {
    return this.snapshots.requestRefresh();
  }

  async retryConnection(): Promise<boolean> {
    if (this.disposed) return false;
    if (this.connection !== 'ready') this.setConnectionState('ready');
    if (!this.state.snapshot) return this.snapshots.recover();
    return this.snapshots.requestRefresh();
  }

  reconnect(): Promise<boolean> {
    return this.retryConnection();
  }

  setConnectionState(connection: ComposerConnectionState): void {
    if (this.disposed) return;
    if (connection === this.connection) {
      if (connection === 'ready' && !this.state.snapshot && this.state.phase === 'error') {
        this.setState({
          ...this.state,
          phase: 'loading',
          errorCode:
            this.state.unknownOperationIds.length > 0 ? this.state.errorCode : null,
        });
        void this.snapshots.recover();
      }
      return;
    }
    this.connection = connection;
    this.snapshots.connectionChanged();
    const losingTransport = connection !== 'ready';
    const pending = isPendingOperationPhase(this.state.operation.state);
    const run = this.operationRun;
    let voice: ComposerVoiceView = this.state.voice;
    if (losingTransport) {
      const lostVoice = this.voiceRuntime.onConnectionLost();
      if (lostVoice) voice = lostVoice;
      this.attachmentRuntime.onConnectionLost();
    }
    const phase = this.phaseForConnection();
    if (losingTransport && pending) {
      this.markUnknown(run, 'operation_outcome_unknown', { phase, voice });
      return;
    }
    if (connection === 'ready' && !this.state.snapshot) {
      this.setState({
        ...this.state,
        phase: 'loading',
        voice,
        errorCode:
          this.state.errorCode === 'offline_no_queue' ||
          this.state.errorCode === 'snapshot_invalid'
            ? null
            : this.state.errorCode,
      });
      void this.snapshots.recover();
      return;
    }
    this.setState({
      ...this.state,
      phase,
      voice,
      errorCode:
        connection === 'ready' &&
        (this.state.errorCode === 'offline_no_queue' ||
          this.state.errorCode === 'snapshot_invalid')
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
    const textError = composerTextError(text, maxLength, { allowEmpty: true });
    if (textError) {
      this.setError(textError);
      return false;
    }
    this.setState({
      ...this.state,
      draft: text,
      errorCode:
        this.state.errorCode === 'draft_too_long' || this.state.errorCode === 'draft_invalid'
          ? null
          : this.state.errorCode,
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
        !isMediaRefToken(entry.attachmentId)
      ) {
        this.setError('attachment_not_ready');
        return false;
      }
      attachmentIds.push(entry.attachmentId);
    }
    const operationId = this.allocateOperationId();
    if (!operationId) return false;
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
    const operationId = this.allocateOperationId();
    if (!operationId) return false;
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

  private async loadUnknownWriteGuard(): Promise<void> {
    if (!this.unknownWriteGuard) return;
    try {
      const ids = await this.unknownWriteGuard.load();
      for (const id of ids) this.unknownOperationIds.add(id);
    } catch {
      this.unknownOperationIds.add(PERSISTENT_GUARD_UNREADABLE);
    }
    if (this.unknownOperationIds.size === 0) return;
    this.setState({
      ...this.state,
      unknownOperationIds: [...this.unknownOperationIds],
      errorCode: 'unknown_write_blocked',
    });
  }

  private markUploadUnknown(uploadId: string, operationId: string | null): void {
    if (this.disposed) return;
    const writeId = operationId ?? 'upload-outcome-unknown';
    this.unknownOperationIds.add(writeId);
    this.persistUnknownWrite(writeId);
    this.snapshots.fence();
    this.operationRun += 1;
    const current = this.state;
    this.setState({
      ...current,
      attachments: current.attachments.map((item) =>
        item.uploadId === uploadId
          ? Object.freeze({
              ...item,
              uploadState: 'failed' as const,
              errorCode: 'attachment_upload_failed' as const,
            })
          : item,
      ),
      operation: {
        kind: null,
        operationId,
        state: 'outcome_unknown',
        errorCode: 'operation_outcome_unknown',
      },
      errorCode: 'operation_outcome_unknown',
      unknownOperationIds: [...this.unknownOperationIds],
    });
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
    if (this.connection !== 'ready') {
      this.markUnknown(run, 'operation_outcome_unknown');
      return false;
    }
    if (receipt.state === 'rejected') {
      this.snapshots.fence();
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
    this.snapshots.fence();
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
    if (this.connection !== 'ready') {
      this.markUnknown(run, 'operation_outcome_unknown');
      return false;
    }
    if (receipt.state === 'rejected') {
      this.snapshots.fence();
      const errorCode = this.rejectedErrorCode('interrupt', receipt.errorCode);
      this.setState({
        ...this.state,
        operation: { kind: 'interrupt', operationId, state: 'rejected', errorCode },
        errorCode,
        noticeCode: null,
      });
      return false;
    }
    this.snapshots.fence();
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
    this.snapshots.fence();
    const operationId = this.state.operation.operationId;
    if (operationId) {
      this.unknownOperationIds.add(operationId);
      this.persistUnknownWrite(operationId);
    }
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

  private persistUnknownWrite(operationId: string): void {
    if (!this.unknownWriteGuard) return;
    void this.unknownWriteGuard.record(operationId).catch(() => {
      if (this.disposed) return;
      this.unknownOperationIds.add(PERSISTENT_GUARD_UNREADABLE);
      this.setError('unknown_write_blocked');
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

  private allocateOperationId(): string | null {
    try {
      return this.operationIds.next();
    } catch {
      this.setError('operation_id_unavailable');
      return null;
    }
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
