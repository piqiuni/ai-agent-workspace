import { createMobileOperationId } from '../../shared/mobileOperationIds';
import { containsLoneSurrogate } from '../cache/strictJson';
import { queryRecoveryOperationStatus } from '../recovery/operationStatus';
import type { ComposePendingJournal } from './composePendingJournal';
import { parseComposeResultRef } from './composeValidation';
import {
  ComposeGatewayError,
  INITIAL_COMPOSE_STATE,
  type ComposeCreateRequest,
  type ComposeGatewayClient,
  type ComposeMode,
  type ComposePendingRecord,
  type ComposePhase,
  type ComposeProviderId,
  type ComposeResultRef,
  type ComposeState,
} from './types';

const MAX_PROMPT_LENGTH = 12_000;
const MAX_MODEL_ID_LENGTH = 200;
const PROMPT_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const MODEL_ID_CONTROL_RE = /[\p{C}\p{Zl}\p{Zp}]/u;

export interface ComposeControllerOptions {
  readonly pendingJournal?: ComposePendingJournal | null;
  readonly createOperationId?: () => string;
  readonly onDraftClear?: () => void;
  readonly statusTimeoutMs?: number;
  readonly now?: () => number;
}

export type ComposeSubmitOutcome =
  | { readonly kind: 'completed'; readonly resultRef: ComposeResultRef }
  | { readonly kind: 'outcome_unknown'; readonly resultRef: ComposeResultRef | null }
  | { readonly kind: 'rejected'; readonly errorCode: string | null }
  | { readonly kind: 'blocked' };

export class MobileComposeController {
  private readonly client: ComposeGatewayClient;
  private readonly pendingJournal: ComposePendingJournal | null;
  private readonly createOperationId: () => string;
  private readonly onDraftClear: (() => void) | undefined;
  private readonly statusTimeoutMs: number;
  private readonly now: () => number;
  private readonly listeners = new Set<(state: ComposeState) => void>();
  private state: ComposeState;
  private generation = 0;
  private disposing = false;
  private statusAbort: AbortController | null = null;

  constructor(
    client: ComposeGatewayClient,
    options: ComposeControllerOptions = {},
  ) {
    this.client = client;
    this.pendingJournal = options.pendingJournal ?? null;
    this.createOperationId = options.createOperationId ?? createMobileOperationId;
    this.onDraftClear = options.onDraftClear;
    this.statusTimeoutMs = options.statusTimeoutMs ?? 5_000;
    this.now = options.now ?? Date.now;
    this.state = Object.freeze({
      ...INITIAL_COMPOSE_STATE,
      writeAccess: Object.freeze({ ...client.writeAccess }),
    });
  }

  getState(): ComposeState {
    return this.state;
  }

  subscribe(listener: (state: ComposeState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async load(): Promise<void> {
    if (this.isStopping()) return;
    const generation = ++this.generation;
    this.setState({
      ...this.state,
      phase: 'loading',
      errorCode: null,
      noticeCode: null,
      writeAccess: Object.freeze({ ...this.client.writeAccess }),
    });

    let hydratedPending: ComposePendingRecord | null = this.state.pending;
    let journalFailed = false;
    if (this.pendingJournal) {
      try {
        hydratedPending = await this.pendingJournal.loadPending();
      } catch {
        journalFailed = true;
      }
      if (generation !== this.generation || this.isStopping()) return;
    }

    try {
      const payload = await this.client.readTargets();
      if (generation !== this.generation || this.isStopping()) return;
      const selection = reconcileSelection(this.state, payload);
      const isEmpty =
        payload.hosts.length === 0 &&
        payload.workspaces.length === 0 &&
        payload.assistants.length === 0;
      const nextPhase: ComposePhase = hydratedPending
        ? 'outcome_unknown'
        : isEmpty
          ? 'empty'
          : 'ready';
      this.setState({
        ...this.state,
        phase: nextPhase,
        hosts: payload.hosts,
        workspaces: payload.workspaces,
        assistants: payload.assistants,
        truncated: payload.truncated,
        ...selection,
        pending: hydratedPending
          ? Object.freeze({
              ...hydratedPending,
              state: 'outcome_unknown',
            })
          : null,
        errorCode: null,
        noticeCode: journalFailed ? 'journal-unavailable' : null,
      });
    } catch (error) {
      if (generation !== this.generation || this.isStopping()) return;
      if (hydratedPending) {
        this.setState({
          ...this.state,
          phase: 'outcome_unknown',
          pending: Object.freeze({
            ...hydratedPending,
            state: 'outcome_unknown',
          }),
          errorCode: error instanceof ComposeGatewayError ? error.code : 'error',
          noticeCode: journalFailed ? 'journal-unavailable' : 'draft-preserved',
        });
        return;
      }
      const phase = errorToPhase(error);
      this.setState({
        ...this.state,
        phase,
        hosts: Object.freeze([]),
        workspaces: Object.freeze([]),
        assistants: Object.freeze([]),
        truncated: false,
        errorCode: error instanceof ComposeGatewayError ? error.code : 'error',
        noticeCode:
          error instanceof ComposeGatewayError && error.code === 'invalid'
            ? 'invalid'
            : journalFailed
              ? 'journal-unavailable'
              : 'draft-preserved',
      });
    }
  }

  refresh(): Promise<void> {
    return this.load();
  }

  selectMode(mode: ComposeMode): void {
    if (this.isLockedOrStopping()) return;
    this.setState({ ...this.state, mode, noticeCode: null, errorCode: null });
  }

  selectHost(hostId: string): void {
    if (this.isLockedOrStopping()) return;
    if (!this.state.hosts.some((host) => host.id === hostId)) return;
    const hostWorkspaces = this.state.workspaces.filter((ws) => ws.hostId === hostId);
    const preferredWorkspace =
      hostWorkspaces.find((ws) => ws.creatable) ?? hostWorkspaces[0];
    const host = this.state.hosts.find((entry) => entry.id === hostId);
    const supportedProvider =
      host?.providers.find((provider) => provider.createSupport === 'supported')?.id ??
      host?.providers[0]?.id ??
      this.state.selectedProvider;
    this.setState({
      ...this.state,
      selectedHostId: hostId,
      selectedWorkspaceId: preferredWorkspace?.id ?? '',
      selectedProvider: supportedProvider,
      noticeCode: null,
      errorCode: null,
    });
  }

  selectWorkspace(workspaceId: string): void {
    if (this.isLockedOrStopping()) return;
    const workspace = this.state.workspaces.find((entry) => entry.id === workspaceId);
    if (!workspace) return;
    this.setState({
      ...this.state,
      selectedHostId: workspace.hostId,
      selectedWorkspaceId: workspace.id,
      noticeCode: null,
      errorCode: null,
    });
  }

  selectProvider(provider: ComposeProviderId): void {
    if (this.isLockedOrStopping()) return;
    this.setState({ ...this.state, selectedProvider: provider, noticeCode: null, errorCode: null });
  }

  selectAssistant(assistantId: string): void {
    if (this.isLockedOrStopping()) return;
    if (!this.state.assistants.some((entry) => entry.id === assistantId)) return;
    this.setState({
      ...this.state,
      selectedAssistantId: assistantId,
      noticeCode: null,
      errorCode: null,
    });
  }

  setModelId(value: string): void {
    if (this.isStopping()) return;
    this.setState({ ...this.state, modelId: value, noticeCode: null });
  }

  setPrompt(value: string): void {
    if (this.isStopping()) return;
    this.setState({ ...this.state, prompt: value, noticeCode: null });
  }

  async submit(): Promise<ComposeSubmitOutcome> {
    if (this.isStopping()) return { kind: 'blocked' };
    if (this.state.phase === 'submitting' || this.state.pending !== null) {
      return { kind: 'blocked' };
    }
    if (this.state.phase !== 'ready' || !this.state.writeAccess.canCreate) {
      return { kind: 'blocked' };
    }
    const validation = this.buildRequest();
    if (!validation.ok) {
      this.setState({ ...this.state, noticeCode: validation.noticeCode });
      return { kind: 'blocked' };
    }
    if (!this.pendingJournal) {
      this.setState({ ...this.state, noticeCode: 'journal-unavailable' });
      return { kind: 'blocked' };
    }

    let operationId: string;
    try {
      operationId = this.createOperationId();
    } catch {
      this.setState({ ...this.state, noticeCode: 'operation-unavailable' });
      return { kind: 'blocked' };
    }

    let pendingRecord: ComposePendingRecord;
    try {
      pendingRecord = await this.pendingJournal.begin({
        operationId,
        request: validation.request,
      });
    } catch {
      this.setState({ ...this.state, noticeCode: 'journal-unavailable' });
      return { kind: 'blocked' };
    }

    const generation = ++this.generation;
    this.setState({
      ...this.state,
      phase: 'submitting',
      pending: pendingRecord,
      confirmedResult: null,
      errorCode: null,
      noticeCode: null,
    });

    try {
      const receipt = await this.client.createSession({
        operationId,
        request: validation.request,
      });
      if (generation !== this.generation || this.isStopping()) {
        return { kind: 'blocked' };
      }
      if (receipt.state === 'completed' || receipt.state === 'accepted') {
        const settled = await this.settlePending(operationId, receipt.resultRef);
        if (!settled) return { kind: 'outcome_unknown', resultRef: receipt.resultRef };
        const isCompleted = receipt.state === 'completed';
        if (isCompleted) {
          this.onDraftClear?.();
        }
        this.setState({
          ...this.state,
          phase: 'completed',
          pending: null,
          confirmedResult: receipt.resultRef,
          ...(isCompleted ? { prompt: '', modelId: '' } : {}),
          errorCode: null,
          noticeCode: null,
        });
        return { kind: 'completed', resultRef: receipt.resultRef };
      }
      if (receipt.state === 'rejected') {
        const settled = await this.settlePending(operationId, null);
        if (!settled) return { kind: 'outcome_unknown', resultRef: null };
        this.setState({
          ...this.state,
          phase: receipt.errorCode === 'authorization_revoked' ? 'revoked' : 'ready',
          pending: null,
          errorCode: receipt.errorCode,
          noticeCode: receipt.errorCode === 'authorization_revoked' ? 'draft-preserved' : 'rejected',
        });
        return { kind: 'rejected', errorCode: receipt.errorCode };
      }
      if (receipt.state !== 'outcome_unknown') {
        return { kind: 'blocked' };
      }
      await this.pendingJournal.markOutcomeUnknown(operationId).catch(() => undefined);
      const unknownRecord: ComposePendingRecord = Object.freeze({
        operationId,
        mode: validation.request.mode,
        targetId: pendingRecord.targetId,
        state: 'outcome_unknown',
        resultRef: receipt.resultRef ?? null,
        recordedAt: pendingRecord.recordedAt || this.now(),
      });
      this.setState({
        ...this.state,
        phase: 'outcome_unknown',
        pending: unknownRecord,
        errorCode: receipt.errorCode,
        noticeCode: 'draft-preserved',
      });
      return { kind: 'outcome_unknown', resultRef: unknownRecord.resultRef };
    } catch {
      if (generation !== this.generation || this.isStopping()) {
        return { kind: 'blocked' };
      }
      await this.pendingJournal.markOutcomeUnknown(operationId).catch(() => undefined);
      const unknownRecord: ComposePendingRecord = Object.freeze({
        ...pendingRecord,
        state: 'outcome_unknown',
      });
      this.setState({
        ...this.state,
        phase: 'outcome_unknown',
        pending: unknownRecord,
        errorCode: 'outcome_unknown',
        noticeCode: 'draft-preserved',
      });
      return { kind: 'outcome_unknown', resultRef: unknownRecord.resultRef };
    }
  }

  async checkOperationStatus(): Promise<void> {
    if (this.isStopping()) return;
    const pending = this.state.pending;
    if (!pending) return;
    this.statusAbort?.abort();
    const controller = new AbortController();
    this.statusAbort = controller;
    const resolution = await queryRecoveryOperationStatus(
      this.client,
      pending.operationId,
      this.statusTimeoutMs,
      controller.signal,
    );
    if (this.statusAbort === controller) this.statusAbort = null;
    if (this.isStopping() || this.state.pending?.operationId !== pending.operationId) {
      return;
    }
    if (resolution.state === 'completed' || resolution.state === 'accepted') {
      const ref = resolution.resultRef ? parseComposeResultRef(resolution.resultRef) : null;
      if (ref) {
        const settled = await this.settlePending(pending.operationId, ref);
        if (!settled) return;
        const isCompleted = resolution.state === 'completed';
        if (isCompleted) {
          this.onDraftClear?.();
        }
        this.setState({
          ...this.state,
          phase: 'completed',
          pending: null,
          confirmedResult: ref,
          ...(isCompleted ? { prompt: '', modelId: '' } : {}),
          errorCode: null,
          noticeCode: null,
        });
        return;
      }
      this.setState({
        ...this.state,
        phase: 'outcome_unknown',
        errorCode: resolution.errorCode ?? 'status_missing_ref',
        noticeCode: 'draft-preserved',
      });
      return;
    }
    if (resolution.state === 'rejected') {
      const settled = await this.settlePending(pending.operationId, null);
      if (!settled) return;
      this.setState({
        ...this.state,
        phase: resolution.errorCode === 'authorization_revoked'
          ? 'revoked'
          : this.hasTargets()
            ? 'ready'
            : 'empty',
        pending: null,
        errorCode: resolution.errorCode,
        noticeCode: resolution.errorCode === 'authorization_revoked' ? 'draft-preserved' : 'rejected',
      });
      return;
    }
    const nextRef = resolution.resultRef
      ? parseComposeResultRef(resolution.resultRef)
      : pending.resultRef;
    this.setState({
      ...this.state,
      phase: 'outcome_unknown',
      pending: Object.freeze({
        ...pending,
        state: 'outcome_unknown',
        resultRef: nextRef ?? null,
      }),
      errorCode: resolution.errorCode,
      noticeCode: resolution.state === 'in_progress' ? 'in-progress' : 'draft-preserved',
    });
  }

  async dismissPending(): Promise<void> {
    if (this.isStopping()) return;
    const pending = this.state.pending;
    if (!pending) return;
    this.statusAbort?.abort();
    this.statusAbort = null;
    const settled = await this.settlePending(pending.operationId, pending.resultRef);
    if (!settled) return;
    this.setState({
      ...this.state,
      phase: this.hasTargets() ? 'ready' : 'empty',
      pending: null,
      errorCode: null,
      noticeCode: 'draft-preserved',
    });
  }

  private async settlePending(
    operationId: string,
    resultRef: ComposeResultRef | null,
  ): Promise<boolean> {
    if (!this.pendingJournal) return true;
    try {
      await this.pendingJournal.settle(operationId);
      return true;
    } catch {
      const current = this.state.pending;
      this.setState({
        ...this.state,
        phase: 'outcome_unknown',
        pending: Object.freeze({
          operationId,
          mode: current?.mode ?? this.state.mode,
          targetId: current?.targetId ?? null,
          state: 'outcome_unknown',
          resultRef: resultRef ?? current?.resultRef ?? null,
          recordedAt: current?.recordedAt ?? this.now(),
        }),
        noticeCode: 'journal-unavailable',
      });
      return false;
    }
  }

  async dispose(): Promise<void> {
    if (this.disposing || this.state.phase === 'disposed') return;
    this.disposing = true;
    this.generation += 1;
    this.statusAbort?.abort();
    this.statusAbort = null;
    this.state = Object.freeze({ ...this.state, phase: 'disposed' });
    this.listeners.clear();
  }

  private buildRequest():
    | { readonly ok: true; readonly request: ComposeCreateRequest }
    | { readonly ok: false; readonly noticeCode: NonNullable<ComposeState['noticeCode']> } {
    const trimmedModel = this.state.modelId.trim();
    if (trimmedModel.length > 0) {
      if (
        trimmedModel.length > MAX_MODEL_ID_LENGTH ||
        MODEL_ID_CONTROL_RE.test(trimmedModel) ||
        containsLoneSurrogate(trimmedModel) ||
        trimmedModel.includes('://')
      ) {
        return { ok: false, noticeCode: 'invalid' };
      }
    }
    const rawPrompt = this.state.prompt;
    const hasPrompt = rawPrompt.trim().length > 0;
    if (hasPrompt) {
      if (
        rawPrompt.length > MAX_PROMPT_LENGTH ||
        PROMPT_CONTROL_RE.test(rawPrompt) ||
        containsLoneSurrogate(rawPrompt)
      ) {
        return { ok: false, noticeCode: 'invalid' };
      }
    }
    if (this.state.mode === 'cli') {
      const host = this.state.hosts.find((entry) => entry.id === this.state.selectedHostId);
      const workspace = this.state.workspaces.find(
        (entry) => entry.id === this.state.selectedWorkspaceId && entry.hostId === this.state.selectedHostId,
      );
      if (!host || !workspace || !workspace.creatable) {
        return { ok: false, noticeCode: 'target-not-creatable' };
      }
      const providerCap = host.providers.find(
        (entry) => entry.id === this.state.selectedProvider,
      );
      if (!providerCap || providerCap.createSupport !== 'supported') {
        return { ok: false, noticeCode: 'provider-not-creatable' };
      }
      return {
        ok: true,
        request: {
          mode: 'cli',
          hostId: host.id,
          workspaceId: workspace.id,
          provider: providerCap.id,
          ...(trimmedModel.length > 0 ? { modelId: trimmedModel } : {}),
          ...(hasPrompt ? { initialPrompt: rawPrompt } : {}),
        },
      };
    }
    const assistant = this.state.assistants.find(
      (entry) => entry.id === this.state.selectedAssistantId,
    );
    if (!assistant || !assistant.available) {
      return { ok: false, noticeCode: 'assistant-not-creatable' };
    }
    return {
      ok: true,
      request: {
        mode: 'assistant',
        assistantId: assistant.id,
        ...(assistant.endpointId ? { endpointId: assistant.endpointId } : {}),
        ...(trimmedModel.length > 0
          ? { modelId: trimmedModel }
          : assistant.modelId
            ? { modelId: assistant.modelId }
            : {}),
        ...(hasPrompt ? { initialPrompt: rawPrompt } : {}),
      },
    };
  }

  private hasTargets(): boolean {
    return (
      this.state.hosts.length > 0 ||
      this.state.workspaces.length > 0 ||
      this.state.assistants.length > 0
    );
  }

  private isLockedOrStopping(): boolean {
    return this.isStopping() || this.state.phase === 'submitting' || this.state.pending !== null;
  }

  private isStopping(): boolean {
    return this.disposing || this.state.phase === 'disposed';
  }

  private setState(next: ComposeState): void {
    if (this.state.phase === 'disposed') return;
    this.state = Object.freeze({ ...next });
    for (const listener of [...this.listeners]) listener(this.state);
  }
}

function reconcileSelection(
  current: ComposeState,
  payload: {
    readonly hosts: ComposeState['hosts'];
    readonly workspaces: ComposeState['workspaces'];
    readonly assistants: ComposeState['assistants'];
  },
) {
  const host =
    payload.hosts.find((entry) => entry.id === current.selectedHostId) ??
    payload.hosts[0];
  const hostId = host?.id ?? '';
  const hostWorkspaces = payload.workspaces.filter((ws) => ws.hostId === hostId);
  const workspace =
    hostWorkspaces.find((entry) => entry.id === current.selectedWorkspaceId) ??
    hostWorkspaces.find((entry) => entry.creatable) ??
    hostWorkspaces[0];
  const existingProvider = host?.providers.find(
    (entry) => entry.id === current.selectedProvider,
  );
  const provider =
    existingProvider ??
    host?.providers.find((entry) => entry.createSupport === 'supported') ??
    host?.providers[0];
  const assistant =
    payload.assistants.find((entry) => entry.id === current.selectedAssistantId) ??
    payload.assistants.find((entry) => entry.available) ??
    payload.assistants[0];
  return {
    selectedHostId: hostId,
    selectedWorkspaceId: workspace?.id ?? '',
    selectedProvider: provider?.id ?? current.selectedProvider,
    selectedAssistantId: assistant?.id ?? '',
  };
}

function errorToPhase(error: unknown): ComposePhase {
  if (!(error instanceof ComposeGatewayError)) return 'error';
  switch (error.code) {
    case 'permission-denied':
      return 'permission-denied';
    case 'unsupported':
      return 'unsupported';
    case 'incompatible':
      return 'incompatible';
    case 'offline':
      return 'offline';
    case 'revoked':
      return 'revoked';
    case 'auth-rejected':
      return 'auth-rejected';
    case 'timeout':
      return 'timeout';
    case 'unknown':
      return 'unknown';
    default:
      return 'error';
  }
}
