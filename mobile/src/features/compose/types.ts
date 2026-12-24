export type ComposeMode = 'cli' | 'assistant';
export type ComposeProviderId = 'codex' | 'claude' | 'agy';
export type ComposeCreateSupport = 'supported' | 'unsupported' | 'unknown';
export type ComposeHostStatus = 'online' | 'offline' | 'degraded' | 'unknown';
export type ComposeWorkspaceVerificationState =
  | 'verified'
  | 'unverified'
  | 'missing'
  | 'host_offline'
  | 'conflict';
export type ComposeWorkspaceReason =
  | 'workspace_unverified'
  | 'missing_path'
  | 'host_offline'
  | 'mapping_conflict';

export interface ComposeProviderCapability {
  readonly id: ComposeProviderId;
  readonly createSupport: ComposeCreateSupport;
  readonly imageInput: boolean;
}

export interface ComposeHostTarget {
  readonly id: string;
  readonly label: string;
  readonly status: ComposeHostStatus;
  readonly providers: readonly ComposeProviderCapability[];
}

export interface ComposeWorkspaceTarget {
  readonly id: string;
  readonly hostId: string;
  readonly label: string;
  readonly branchLabel?: string;
  readonly verificationState: ComposeWorkspaceVerificationState;
  readonly creatable: boolean;
  readonly reason?: ComposeWorkspaceReason;
}

export interface ComposeAssistantTarget {
  readonly id: string;
  readonly name: string;
  readonly capability: 'chat-only' | 'tool-capable';
  readonly modelLabel: string;
  readonly endpointId: string | null;
  readonly modelId: string | null;
  readonly available: boolean;
}

export interface ComposeTargetsPayload {
  readonly hosts: readonly ComposeHostTarget[];
  readonly workspaces: readonly ComposeWorkspaceTarget[];
  readonly assistants: readonly ComposeAssistantTarget[];
  readonly truncated: boolean;
}

export type ComposeCreateRequest =
  | {
      readonly mode: 'cli';
      readonly hostId: string;
      readonly workspaceId: string;
      readonly provider: ComposeProviderId;
      readonly modelId?: string;
      readonly initialPrompt?: string;
    }
  | {
      readonly mode: 'assistant';
      readonly assistantId: string;
      readonly endpointId?: string;
      readonly modelId?: string;
      readonly initialPrompt?: string;
    };

export interface ComposeResultRef {
  readonly kind: 'conversation' | 'model_chat';
  readonly id: string;
}

export type ComposeGatewayErrorCode =
  | 'permission-denied'
  | 'unsupported'
  | 'incompatible'
  | 'offline'
  | 'revoked'
  | 'auth-rejected'
  | 'timeout'
  | 'invalid'
  | 'unknown'
  | 'error'
  | 'conflict'
  | 'provider-unsupported';

export class ComposeGatewayError extends Error {
  readonly code: ComposeGatewayErrorCode;

  constructor(code: ComposeGatewayErrorCode) {
    super(code);
    this.name = 'ComposeGatewayError';
    this.code = code;
  }
}

export type ComposeCreateReceipt =
  | {
      readonly state: 'completed' | 'accepted';
      readonly resultRef: ComposeResultRef;
    }
  | {
      readonly state: 'rejected';
      readonly errorCode: string | null;
    }
  | {
      readonly state: 'outcome_unknown';
      readonly resultRef?: ComposeResultRef;
      readonly errorCode: string | null;
    };

export interface ComposeOperationStatusResult {
  readonly operationId: string;
  readonly state:
    | 'not_seen'
    | 'in_progress'
    | 'accepted'
    | 'completed'
    | 'rejected'
    | 'outcome_unknown'
    | 'expired'
    | 'unavailable';
  readonly resultRef?: ComposeResultRef | null;
  readonly errorCode?: string | null;
}

export interface ComposeWriteAccess {
  readonly canCreate: boolean;
  readonly reason: 'ready' | 'permission-denied' | 'unsupported' | 'incompatible' | 'unknown';
}

export interface ComposeGatewayClient {
  readonly writeAccess: ComposeWriteAccess;
  readTargets(): Promise<ComposeTargetsPayload>;
  createSession(input: {
    readonly operationId: string;
    readonly request: ComposeCreateRequest;
  }): Promise<ComposeCreateReceipt>;
  resolveOperation(input: {
    readonly operationId: string;
  }): Promise<ComposeOperationStatusResult>;
}

export interface ComposePendingRecord {
  readonly operationId: string;
  readonly mode: ComposeMode;
  readonly targetId: string | null;
  readonly state: 'pending' | 'outcome_unknown';
  readonly resultRef: ComposeResultRef | null;
  readonly recordedAt: number;
}

export type ComposePhase =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'empty'
  | 'submitting'
  | 'completed'
  | 'outcome_unknown'
  | 'offline'
  | 'permission-denied'
  | 'unsupported'
  | 'incompatible'
  | 'revoked'
  | 'auth-rejected'
  | 'timeout'
  | 'unknown'
  | 'error'
  | 'disposed';

export interface ComposeState {
  readonly phase: ComposePhase;
  readonly hosts: readonly ComposeHostTarget[];
  readonly workspaces: readonly ComposeWorkspaceTarget[];
  readonly assistants: readonly ComposeAssistantTarget[];
  readonly truncated: boolean;
  readonly writeAccess: ComposeWriteAccess;
  readonly mode: ComposeMode;
  readonly selectedHostId: string;
  readonly selectedWorkspaceId: string;
  readonly selectedProvider: ComposeProviderId;
  readonly selectedAssistantId: string;
  readonly modelId: string;
  readonly prompt: string;
  readonly errorCode: string | null;
  readonly noticeCode:
    | null
    | 'draft-preserved'
    | 'rejected'
    | 'invalid'
    | 'operation-unavailable'
    | 'journal-unavailable'
    | 'target-not-creatable'
    | 'provider-not-creatable'
    | 'assistant-not-creatable'
    | 'in-progress';
  readonly pending: ComposePendingRecord | null;
  readonly confirmedResult: ComposeResultRef | null;
}

export const INITIAL_COMPOSE_STATE: ComposeState = Object.freeze({
  phase: 'idle',
  hosts: Object.freeze([]),
  workspaces: Object.freeze([]),
  assistants: Object.freeze([]),
  truncated: false,
  writeAccess: Object.freeze({ canCreate: false, reason: 'unknown' }),
  mode: 'cli',
  selectedHostId: '',
  selectedWorkspaceId: '',
  selectedProvider: 'codex',
  selectedAssistantId: '',
  modelId: '',
  prompt: '',
  errorCode: null,
  noticeCode: null,
  pending: null,
  confirmedResult: null,
});
