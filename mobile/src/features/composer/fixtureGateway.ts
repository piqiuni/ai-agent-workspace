import type { ProviderId, SessionSummary } from '../../domain/types';
import type {
  ComposerGatewayClient,
  ComposerModelOption,
  ComposerOperationKind,
  ComposerOperationReceipt,
  ComposerPermissionOption,
  ComposerSnapshot,
} from './types';

const DEFAULT_DELAY_MS = 220;
export interface FixtureComposerGatewayOptions {
  readonly delayMs?: number;
}

function modelCatalog(
  provider: ProviderId,
  modelLabel: string,
): { readonly currentId: string; readonly models: readonly ComposerModelOption[] } {
  const presets: Readonly<Record<ProviderId, readonly ComposerModelOption[]>> = {
    codex: [
      { id: 'codex-gpt-5.4', label: 'GPT-5.4', available: true },
      { id: 'codex-gpt-5.4-mini', label: 'GPT-5.4 mini', available: true },
      { id: 'codex-gpt-5-codex', label: 'GPT-5 Codex', available: true },
    ],
    claude: [
      { id: 'claude-sonnet', label: 'Sonnet', available: true },
      { id: 'claude-opus', label: 'Opus', available: true },
      { id: 'claude-haiku', label: 'Haiku', available: true },
    ],
    agy: [
      { id: 'agy-gemini-pro', label: 'Gemini Pro', available: true },
      { id: 'agy-gemini-flash', label: 'Gemini Flash', available: true },
    ],
    direct: [
      { id: 'direct-qwen-coder', label: 'Qwen 3 Coder', available: true },
      { id: 'direct-gpt-5', label: 'GPT-5', available: true },
    ],
  };
  const models = presets[provider];
  const matched = models.find((model) => model.label === modelLabel);
  if (matched) return { currentId: matched.id, models };
  const currentId = `${provider}-current`;
  return {
    currentId,
    models: [{ id: currentId, label: modelLabel, available: true }, ...models],
  };
}

function permissionCatalog(provider: ProviderId): {
  readonly currentId: string;
  readonly permissions: readonly ComposerPermissionOption[];
} {
  const permissions =
    provider === 'direct'
      ? [
          {
            id: 'chat-only',
            label: 'Chat only',
            detail: 'Answer without project tools.',
          },
          {
            id: 'workspace-tools',
            label: 'Workspace tools',
            detail: 'Allow explicitly granted workspace tools.',
          },
        ]
      : [
          {
            id: 'read-only',
            label: 'Read only',
            detail: 'Inspect files without changing the workspace.',
          },
          {
            id: 'workspace',
            label: 'Workspace',
            detail: 'Allow edits inside the selected workspace.',
          },
          {
            id: 'full-access',
            label: 'Full access',
            detail: 'Allow commands using the session permissions.',
          },
        ];
  return {
    currentId: provider === 'direct' ? 'chat-only' : 'workspace',
    permissions,
  };
}

export function createFixtureComposerSnapshot(session: SessionSummary): ComposerSnapshot {
  const models = modelCatalog(session.provider, session.modelLabel);
  const permissions = permissionCatalog(session.provider);
  const currentPermission =
    permissions.permissions.find((entry) => entry.id === permissions.currentId) ??
    permissions.permissions[0]!;
  return Object.freeze({
    sessionId: session.id,
    sessionState: session.status,
    provider: session.provider,
    providerLabel: session.providerLabel,
    modelId: models.currentId,
    modelLabel: session.modelLabel,
    permissionId: currentPermission.id,
    permissionLabel: currentPermission.label,
    models: models.models,
    permissions: permissions.permissions,
    capabilities: Object.freeze({
      send: 'supported',
      interrupt: 'supported',
      cancelPending: 'supported',
      attachments: 'supported',
      voice: 'supported',
      modelSelection: 'supported',
      permissionSelection: 'supported',
    }),
    limits: Object.freeze({
      maxTextLength: 32_000,
      maxAttachments: 6,
      maxAttachmentBytes: 20 * 1024 * 1024,
      maxRecordingMs: 120_000,
      allowedAttachmentKinds: Object.freeze(['image', 'file'] as const),
    }),
  });
}

interface PendingFixtureOperation {
  readonly kind: ComposerOperationKind;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (receipt: ComposerOperationReceipt) => void;
}

function rejectedReceipt(
  operationId: string,
  errorCode: string,
): ComposerOperationReceipt {
  return {
    operationId,
    state: 'rejected',
    errorCode,
    safeToResendSameOperationId: false,
  };
}

export function createFixtureComposerGateway(
  session: SessionSummary,
  options: FixtureComposerGatewayOptions = {},
): ComposerGatewayClient {
  const operationDelay = Math.max(0, options.delayMs ?? DEFAULT_DELAY_MS);
  const transferDelay = Math.max(0, options.delayMs ?? 140);
  let snapshot = createFixtureComposerSnapshot(session);
  const pending = new Map<string, PendingFixtureOperation>();

  const delay = async (signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) {
      const aborted = new Error('attachment_upload_aborted');
      aborted.name = 'AbortError';
      throw aborted;
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, transferDelay);
      const abort = () => {
        clearTimeout(timer);
        const error = new Error('attachment_upload_aborted');
        error.name = 'AbortError';
        reject(error);
      };
      signal?.addEventListener('abort', abort, { once: true });
    });
  };

  const scheduleOperation = (
    operationId: string,
    kind: ComposerOperationKind,
    onAccepted: () => void,
  ): Promise<ComposerOperationReceipt> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(operationId);
        onAccepted();
        resolve({
          operationId,
          state: 'accepted',
          errorCode: null,
          safeToResendSameOperationId: false,
        });
      }, operationDelay);
      pending.set(operationId, { kind, timer, resolve });
    });

  return {
    async loadSnapshot(sessionId) {
      if (sessionId !== snapshot.sessionId) throw new Error('fixture_session_mismatch');
      return snapshot;
    },
    send(input) {
      return scheduleOperation(input.operationId, 'send', () => {
        snapshot = Object.freeze({ ...snapshot, sessionState: 'running' });
      });
    },
    interrupt(input) {
      return scheduleOperation(input.operationId, 'interrupt', () => {
        snapshot = Object.freeze({ ...snapshot, sessionState: 'idle' });
      });
    },
    async cancelPending(input) {
      const entry = pending.get(input.operationId);
      if (!entry || entry.kind !== input.kind) {
        return {
          operationId: input.operationId,
          state: 'not_cancelable',
          errorCode: 'already_dispatched',
        };
      }
      clearTimeout(entry.timer);
      pending.delete(input.operationId);
      entry.resolve(rejectedReceipt(input.operationId, 'canceled_before_dispatch'));
      return { operationId: input.operationId, state: 'canceled', errorCode: null };
    },
    async uploadAttachment(input, options) {
      await delay(options?.signal);
      return {
        attachmentId: '_-000000000000000000000000000001',
        name: input.attachment.name,
        kind: input.attachment.kind,
        mimeType: input.attachment.mimeType,
        sizeBytes: input.attachment.sizeBytes,
      };
    },
    async transcribeVoice(input) {
      await delay();
      return {
        operationId: input.operationId,
        state: 'completed',
        text: 'Voice note captured on mobile.',
        errorCode: null,
        safeToResendSameOperationId: false,
      };
    },
    dispose() {
      for (const [operationId, entry] of pending) {
        clearTimeout(entry.timer);
        entry.resolve(rejectedReceipt(operationId, 'fixture_disposed'));
      }
      pending.clear();
    },
  };
}
