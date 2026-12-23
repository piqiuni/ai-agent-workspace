import type {
  AttentionItem,
  HostGroup,
  SessionSummary,
  WorkspaceSummary,
} from '../../domain/types';
import type { GatewayIdentity, WorkCursor } from './gatewayIdentity';

export type { GatewayIdentity, GatewayMode, WorkCursor } from './gatewayIdentity';

export interface WorkEventEnvelope {
  readonly streamId: string;
  readonly epoch: string;
  readonly seq: number;
}

export type WorkGatewayWireProvider = 'codex' | 'claude-code' | 'agy';

export type WorkGatewayWireSession =
  Omit<SessionSummary, 'provider'> & {
    readonly provider: WorkGatewayWireProvider;
  };

export type WorkGatewayWireWorkspace =
  Omit<WorkspaceSummary, 'sessions'> & {
    readonly sessions: readonly WorkGatewayWireSession[];
  };

export type WorkGatewayWireHost =
  Omit<HostGroup, 'workspaces'> & {
    readonly workspaces: readonly WorkGatewayWireWorkspace[];
  };

export interface WorkGatewayWireSnapshot {
  readonly streamId: string;
  readonly epoch: string;
  readonly seq: number;
  readonly hosts: readonly WorkGatewayWireHost[];
  readonly attention: readonly AttentionItem[];
}

export interface WorkGatewaySnapshot {
  readonly streamId: string;
  readonly epoch: string;
  readonly seq: number;
  readonly hosts: readonly HostGroup[];
  readonly attention: readonly AttentionItem[];
}

export type WorkGatewayWireEvent =
  | {
      readonly type: 'session.upsert';
      readonly streamId: string;
      readonly epoch: string;
      readonly seq: number;
      readonly hostId: string;
      readonly workspaceId: string;
      readonly session: WorkGatewayWireSession;
    }
  | {
      readonly type: 'session.remove';
      readonly streamId: string;
      readonly epoch: string;
      readonly seq: number;
      readonly sessionId: string;
    }
  | {
      readonly type: 'attention.upsert';
      readonly streamId: string;
      readonly epoch: string;
      readonly seq: number;
      readonly item: AttentionItem;
    }
  | {
      readonly type: 'attention.remove';
      readonly streamId: string;
      readonly epoch: string;
      readonly seq: number;
      readonly attentionId: string;
    };

export type WorkGatewayEvent =
  | {
      readonly type: 'session.upsert';
      readonly streamId: string;
      readonly epoch: string;
      readonly seq: number;
      readonly hostId: string;
      readonly workspaceId: string;
      readonly session: HostGroup['workspaces'][number]['sessions'][number];
    }
  | {
      readonly type: 'session.remove';
      readonly streamId: string;
      readonly epoch: string;
      readonly seq: number;
      readonly sessionId: string;
    }
  | {
      readonly type: 'attention.upsert';
      readonly streamId: string;
      readonly epoch: string;
      readonly seq: number;
      readonly item: AttentionItem;
    }
  | {
      readonly type: 'attention.remove';
      readonly streamId: string;
      readonly epoch: string;
      readonly seq: number;
      readonly attentionId: string;
    };

export interface WorkGatewaySubscription {
  ack(cursor: WorkCursor): void | Promise<void>;
  close(): void | Promise<void>;
}

export type WorkResyncReason =
  | 'epoch_changed'
  | 'cursor_expired'
  | 'cursor_ahead'
  | 'buffer_overrun'
  | 'schema_changed'
  | 'server_reset';

export interface WorkGatewayClient {
  fetchSnapshot(input: {
    readonly cursor: WorkCursor | null;
  }): Promise<unknown>;
  subscribe(input: {
    readonly cursor: WorkCursor;
    readonly onEvent: (event: unknown) => void;
    readonly onDisconnect: () => void;
    readonly onResync?: (reason: WorkResyncReason) => void;
  }): Promise<WorkGatewaySubscription>;
}

export type WorkPhase =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'empty'
  | 'offline'
  | 'resyncing'
  | 'error'
  | 'revoked'
  | 'disposed';

export type WorkErrorCode =
  | 'snapshot_failed'
  | 'subscription_failed'
  | 'malformed_snapshot'
  | 'event_gap'
  | 'event_epoch_mismatch'
  | 'event_stream_mismatch'
  | 'event_invalid'
  | 'event_target_missing'
  | 'ack_failed'
  | 'authorization_revoked'
  | 'permission_denied'
  | 'unsupported'
  | 'incompatible'
  | 'unknown_result'
  | 'cursor_expired'
  | 'cursor_ahead'
  | 'buffer_overrun'
  | 'schema_changed'
  | 'server_reset';

export interface WorkState {
  readonly phase: WorkPhase;
  readonly identity: GatewayIdentity | null;
  readonly scopeKey: string | null;
  readonly hosts: readonly HostGroup[];
  readonly attention: readonly AttentionItem[];
  readonly cursor: WorkCursor | null;
  readonly errorCode: WorkErrorCode | null;
  readonly cached: boolean;
  readonly revision: number;
}

export const INITIAL_WORK_STATE: WorkState = Object.freeze({
  phase: 'idle',
  identity: null,
  scopeKey: null,
  hosts: Object.freeze([]),
  attention: Object.freeze([]),
  cursor: null,
  errorCode: null,
  cached: false,
  revision: 0,
});
