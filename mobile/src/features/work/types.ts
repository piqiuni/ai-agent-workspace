import type {
  AttentionItem,
  HostGroup,
  SessionSummary,
  WorkspaceSummary,
} from '../../domain/types';

export interface WorkCursor {
  readonly epoch: string;
  readonly sequence: number;
}

export interface WorkEventEnvelope {
  readonly epoch: string;
  readonly sequence: number;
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
  readonly epoch: string;
  readonly sequence: number;
  readonly hosts: readonly WorkGatewayWireHost[];
  readonly attention: readonly AttentionItem[];
}

export interface WorkGatewaySnapshot {
  readonly epoch: string;
  readonly sequence: number;
  readonly hosts: readonly HostGroup[];
  readonly attention: readonly AttentionItem[];
}

export type WorkGatewayWireEvent =
  | {
      readonly type: 'session.upsert';
      readonly epoch: string;
      readonly sequence: number;
      readonly hostId: string;
      readonly workspaceId: string;
      readonly session: WorkGatewayWireSession;
    }
  | {
      readonly type: 'session.remove';
      readonly epoch: string;
      readonly sequence: number;
      readonly sessionId: string;
    }
  | {
      readonly type: 'attention.upsert';
      readonly epoch: string;
      readonly sequence: number;
      readonly item: AttentionItem;
    }
  | {
      readonly type: 'attention.remove';
      readonly epoch: string;
      readonly sequence: number;
      readonly attentionId: string;
    };

export type WorkGatewayEvent =
  | {
      readonly type: 'session.upsert';
      readonly epoch: string;
      readonly sequence: number;
      readonly hostId: string;
      readonly workspaceId: string;
      readonly session: HostGroup['workspaces'][number]['sessions'][number];
    }
  | {
      readonly type: 'session.remove';
      readonly epoch: string;
      readonly sequence: number;
      readonly sessionId: string;
    }
  | {
      readonly type: 'attention.upsert';
      readonly epoch: string;
      readonly sequence: number;
      readonly item: AttentionItem;
    }
  | {
      readonly type: 'attention.remove';
      readonly epoch: string;
      readonly sequence: number;
      readonly attentionId: string;
    };

export interface WorkGatewaySubscription {
  close(): void | Promise<void>;
}

export interface WorkGatewayClient {
  fetchSnapshot(input: {
    readonly cursor: WorkCursor | null;
  }): Promise<unknown>;
  subscribe(input: {
    readonly cursor: WorkCursor;
    readonly onEvent: (event: unknown) => void;
    readonly onDisconnect: () => void;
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
  | 'disposed';

export type WorkErrorCode =
  | 'snapshot_failed'
  | 'subscription_failed'
  | 'malformed_snapshot'
  | 'event_gap'
  | 'event_epoch_mismatch'
  | 'event_invalid'
  | 'event_target_missing';

export interface WorkState {
  readonly phase: WorkPhase;
  readonly hosts: readonly HostGroup[];
  readonly attention: readonly AttentionItem[];
  readonly cursor: WorkCursor | null;
  readonly errorCode: WorkErrorCode | null;
  readonly cached: boolean;
  readonly revision: number;
}

export const INITIAL_WORK_STATE: WorkState = Object.freeze({
  phase: 'idle',
  hosts: Object.freeze([]),
  attention: Object.freeze([]),
  cursor: null,
  errorCode: null,
  cached: false,
  revision: 0,
});
