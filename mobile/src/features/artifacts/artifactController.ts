import {
  createArtifactEmbedIntent as evaluateArtifactEmbedIntent,
  createExternalLinkIntent as evaluateExternalLinkIntent,
  createServiceOpenIntent as evaluateServiceOpenIntent,
} from './linkPolicy';
import { resolveArtifactLimits } from './policy';
import { projectArtifactSnapshot } from './snapshotProjection';
import {
  createDownloadIntent as evaluateDownloadIntent,
  createShareIntent as evaluateShareIntent,
} from './transferIntent';
import {
  isRecord,
  isSafeText,
} from './validation';
import {
  EMPTY_ARTIFACT_STATE,
  type ArtifactGatewayClient,
  type ArtifactIntentDenyReason,
  type ArtifactIntentResult,
  type ArtifactLimits,
  type ArtifactSnapshot,
  type ArtifactState,
  type DownloadedArtifactReceipt,
  type ExternalLinkPolicy,
  type ServiceOpenMode,
} from './types';

function denied(
  reason: ArtifactIntentDenyReason,
): Extract<ArtifactIntentResult, { readonly ok: false }> {
  return Object.freeze({ ok: false, reason });
}

export function isArtifactGatewayClient(value: unknown): value is ArtifactGatewayClient {
  return isRecord(value) && typeof value.readSnapshot === 'function';
}

export class ArtifactController {
  private readonly client: ArtifactGatewayClient;
  private readonly limits: ArtifactLimits;
  private readonly listeners = new Set<(state: ArtifactState) => void>();
  private state: ArtifactState = EMPTY_ARTIFACT_STATE;
  private activeSessionId: string | null = null;
  private generation = 0;

  constructor(options: {
    readonly client: ArtifactGatewayClient;
    readonly limits?: Partial<ArtifactLimits>;
  }) {
    if (!options || !isArtifactGatewayClient(options.client)) {
      throw new TypeError('invalid_artifacts_client');
    }
    this.client = options.client;
    this.limits = resolveArtifactLimits(options.limits);
  }

  getState(): ArtifactState {
    return this.state;
  }

  subscribe(listener: (state: ArtifactState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async load(sessionId: string): Promise<void> {
    if (this.isDisposed()) return;
    if (!isSafeText(sessionId, 2_048)) {
      this.update({ phase: 'error', errorCode: 'invalid_session' });
      return;
    }
    this.activeSessionId = sessionId;
    const generation = ++this.generation;
    this.update({
      phase: this.state.snapshot ? this.state.phase : 'loading',
      errorCode: null,
    });
    try {
      const raw = await this.client.readSnapshot({ sessionId });
      const snapshot = projectArtifactSnapshot(raw, this.limits, sessionId);
      if (generation !== this.generation || this.isDisposed()) return;
      if (!snapshot) {
        this.update({
          phase: this.state.snapshot ? 'offline' : 'error',
          errorCode: 'artifacts_invalid',
        });
        return;
      }
      const empty =
        snapshot.diff.files.length === 0 &&
        snapshot.artifacts.length === 0 &&
        snapshot.services.length === 0;
      const currentFile = snapshot.diff.files.find(
        (file) => file.id === this.state.selectedFileId,
      );
      const currentArtifact = snapshot.artifacts.find(
        (artifact) => artifact.id === this.state.selectedArtifactId,
      );
      this.update({
        phase: empty ? 'empty' : 'ready',
        snapshot,
        selectedFileId: currentFile?.id ?? snapshot.diff.files[0]?.id ?? null,
        selectedArtifactId: currentArtifact?.id ?? snapshot.artifacts[0]?.id ?? null,
        errorCode: null,
      });
    } catch (cause) {
      if (generation !== this.generation || this.isDisposed()) return;
      const code =
        cause && typeof cause === 'object'
          ? (cause as { readonly code?: unknown }).code
          : null;
      const permissionFailure =
        code === 'permission-denied' ||
        code === 'permission_denied' ||
        code === 'forbidden' ||
        code === 'revoked' ||
        code === 'authorization_revoked';
      const unsupportedFailure =
        code === 'unsupported-capability' || code === 'unsupported-method';
      if (permissionFailure) {
        this.update({
          phase: 'error',
          snapshot: null,
          selectedFileId: null,
          selectedArtifactId: null,
          errorCode: 'artifacts_permission_denied',
        });
        return;
      }
      if (unsupportedFailure) {
        this.update({
          phase: 'error',
          snapshot: null,
          selectedFileId: null,
          selectedArtifactId: null,
          errorCode: 'artifacts_unsupported',
        });
        return;
      }
      const offline =
        code === 'offline' || code === 'transport-unavailable';
      const errorCode =
        offline ? 'artifacts_offline' : 'artifacts_unavailable';
      this.update({
        phase: this.state.snapshot || offline ? 'offline' : 'error',
        errorCode,
      });
    }
  }

  async refresh(): Promise<void> {
    if (this.activeSessionId) await this.load(this.activeSessionId);
  }

  markOffline(): void {
    if (this.isDisposed()) return;
    this.update({
      phase: this.state.snapshot ? 'offline' : 'error',
      errorCode: this.state.snapshot ? this.state.errorCode : 'artifacts_unavailable',
    });
  }

  selectFile(fileId: string | null): void {
    if (this.isDisposed()) return;
    if (fileId === null) {
      this.update({ selectedFileId: null });
      return;
    }
    if (!this.state.snapshot?.diff.files.some((file) => file.id === fileId)) return;
    this.update({ selectedFileId: fileId });
  }

  selectArtifact(artifactId: string | null): void {
    if (this.isDisposed()) return;
    if (artifactId === null) {
      this.update({ selectedArtifactId: null });
      return;
    }
    if (!this.state.snapshot?.artifacts.some((artifact) => artifact.id === artifactId)) return;
    this.update({ selectedArtifactId: artifactId });
  }

  createExternalLinkIntent(
    rawUrl: unknown,
    options: {
      readonly userConfirmed: boolean;
      readonly policy?: ExternalLinkPolicy;
    },
  ): ArtifactIntentResult {
    return evaluateExternalLinkIntent(rawUrl, options);
  }

  createArtifactEmbedIntent(
    artifactId: string,
    options: { readonly userInitiated: boolean },
  ): ArtifactIntentResult {
    const ready = this.requireReady();
    if (!ready.ok) return ready;
    const artifact = ready.snapshot.artifacts.find((entry) => entry.id === artifactId);
    if (!artifact) return denied('artifact_missing');
    return evaluateArtifactEmbedIntent(artifact, options);
  }

  createDownloadIntent(
    artifactId: string,
    options: { readonly userInitiated: boolean },
  ): ArtifactIntentResult {
    const ready = this.requireReady();
    if (!ready.ok) return ready;
    const artifact = ready.snapshot.artifacts.find((entry) => entry.id === artifactId);
    if (!artifact) return denied('artifact_missing');
    return evaluateDownloadIntent(artifact, {
      userInitiated: options.userInitiated,
      limits: this.limits,
    });
  }

  createShareIntent(
    artifactId: string,
    receipt: DownloadedArtifactReceipt | unknown,
    options: { readonly userInitiated: boolean },
  ): ArtifactIntentResult {
    const ready = this.requireReady();
    if (!ready.ok) return ready;
    const artifact = ready.snapshot.artifacts.find((entry) => entry.id === artifactId);
    if (!artifact) return denied('artifact_missing');
    return evaluateShareIntent(artifact, receipt, {
      userInitiated: options.userInitiated,
      limits: this.limits,
    });
  }

  createServiceOpenIntent(
    serviceId: string,
    options: {
      readonly mode: ServiceOpenMode;
      readonly userInitiated: boolean;
      readonly confirmed?: boolean;
    },
  ): ArtifactIntentResult {
    const ready = this.requireReady();
    if (!ready.ok) return ready;
    const service = ready.snapshot.services.find((entry) => entry.id === serviceId);
    if (!service) return denied('service_missing');
    return evaluateServiceOpenIntent(service, options);
  }

  async dispose(): Promise<void> {
    if (this.isDisposed()) return;
    this.generation += 1;
    this.activeSessionId = null;
    this.update({ phase: 'disposed' });
    this.listeners.clear();
  }

  private requireReady():
    | { readonly ok: true; readonly snapshot: ArtifactSnapshot }
    | Extract<ArtifactIntentResult, { readonly ok: false }> {
    if (this.isDisposed()) return denied('not_ready');
    if (this.state.phase === 'offline') return denied('offline');
    if (this.state.phase !== 'ready' || !this.state.snapshot) {
      return denied('not_ready');
    }
    return { ok: true, snapshot: this.state.snapshot };
  }

  private update(patch: Partial<ArtifactState>): void {
    if (this.isDisposed()) return;
    this.state = Object.freeze({
      ...this.state,
      ...patch,
      revision: this.state.revision + 1,
    });
    for (const listener of [...this.listeners]) listener(this.state);
  }

  private isDisposed(): boolean {
    return this.state.phase === 'disposed';
  }
}
