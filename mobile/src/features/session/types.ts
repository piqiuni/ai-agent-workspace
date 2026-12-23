import type { StreamCursor } from '@sovrel/mobile-contracts';
import type { GatewayIdentity } from '../work/gatewayIdentity';

export const SESSION_TRANSCRIPT_TOPIC = 'session.transcript';
export const MAX_SESSION_BLOCKS = 32;
export const MAX_SESSION_ITEMS = 800;
export const MAX_SESSION_PAGE_ITEMS = 200;
export const MAX_SESSION_DIFF_LINES = 200;
export const MAX_SESSION_TEXT_LENGTH = 16 * 1024;
export const MAX_SESSION_ITEM_TEXT_LENGTH = 32 * 1024;

export type SessionRole = 'user' | 'assistant' | 'system';
export type ToolStatus = 'running' | 'completed' | 'failed';
export type NoticeTone = 'info' | 'warning' | 'danger' | 'success';

export type SessionRichBlock =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'code'; readonly language: string; readonly code: string }
  | {
      readonly kind: 'diff';
      readonly label: string;
      readonly lines: readonly {
        readonly kind: 'context' | 'added' | 'removed';
        readonly text: string;
      }[];
    }
  | {
      readonly kind: 'media';
      readonly mediaId: string;
      readonly mediaKind: 'image' | 'file' | 'audio' | 'video';
      readonly label: string;
      readonly detail: string;
    };

export type SessionTranscriptItem =
  | {
      readonly id: string;
      readonly kind: 'message';
      readonly role: SessionRole;
      readonly authorLabel: string;
      readonly timeLabel: string;
      readonly blocks: readonly SessionRichBlock[];
    }
  | {
      readonly id: string;
      readonly kind: 'reasoning';
      readonly authorLabel: string;
      readonly timeLabel: string;
      readonly title: string;
      readonly blocks: readonly SessionRichBlock[];
    }
  | {
      readonly id: string;
      readonly kind: 'tool';
      readonly authorLabel: string;
      readonly timeLabel: string;
      readonly toolName: string;
      readonly summary: string;
      readonly status: ToolStatus;
      readonly output: readonly SessionRichBlock[];
    }
  | {
      readonly id: string;
      readonly kind: 'notice';
      readonly text: string;
      readonly tone: NoticeTone;
    };

export interface SessionSnapshot {
  readonly sessionId: string;
  readonly cursor: StreamCursor;
  readonly items: readonly SessionTranscriptItem[];
  readonly olderPageToken: string | null;
}

export interface SessionHistoryPage {
  readonly sessionId: string;
  readonly items: readonly SessionTranscriptItem[];
  readonly olderPageToken: string | null;
}

export type SessionDelta =
  | {
      readonly kind: 'item.upsert';
      readonly item: SessionTranscriptItem;
      readonly beforeItemId: string | null;
    }
  | { readonly kind: 'item.remove'; readonly itemId: string };

export type SessionStagePhase =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'empty'
  | 'offline'
  | 'resyncing'
  | 'error'
  | 'revoked'
  | 'disposed';

export type SessionStageErrorCode =
  | 'snapshot_failed'
  | 'subscription_failed'
  | 'malformed_snapshot'
  | 'malformed_event'
  | 'event_gap'
  | 'event_epoch_mismatch'
  | 'event_stream_mismatch'
  | 'event_target_missing'
  | 'cursor_expired'
  | 'cursor_ahead'
  | 'buffer_overrun'
  | 'schema_changed'
  | 'server_reset'
  | 'resync_required'
  | 'stream_closed'
  | 'ack_failed'
  | 'history_failed'
  | 'history_limit_reached'
  | 'history_no_progress'
  | 'authorization_revoked'
  | 'permission_denied'
  | 'unsupported'
  | 'incompatible'
  | 'unknown_result'
  | 'source_unavailable';

export interface SessionGatewaySubscription {
  readonly subscriptionId?: string;
  ack(cursor: StreamCursor): void | Promise<void>;
  close(): void | Promise<void>;
}

export interface SessionStageGatewayClient {
  fetchSnapshot(input: {
    readonly sessionId: string;
    readonly cursor: StreamCursor | null;
  }): Promise<unknown>;
  loadOlder(input: {
    readonly sessionId: string;
    readonly pageToken: string;
  }): Promise<unknown>;
  subscribe(input: {
    readonly sessionId: string;
    readonly cursor: StreamCursor;
    readonly onEvent: (event: unknown) => void;
    readonly onDisconnect: () => void;
  }): Promise<SessionGatewaySubscription>;
}

export interface SessionStageState {
  readonly phase: SessionStagePhase;
  readonly identity: GatewayIdentity | null;
  readonly scopeKey: string | null;
  readonly sessionId: string | null;
  readonly items: readonly SessionTranscriptItem[];
  readonly cursor: StreamCursor | null;
  readonly olderPageToken: string | null;
  readonly loadingOlder: boolean;
  readonly errorCode: SessionStageErrorCode | null;
  readonly historyErrorCode: SessionStageErrorCode | null;
  readonly cached: boolean;
  readonly revision: number;
}

export const INITIAL_SESSION_STAGE_STATE: SessionStageState = Object.freeze({
  phase: 'idle',
  identity: null,
  scopeKey: null,
  sessionId: null,
  items: Object.freeze([]),
  cursor: null,
  olderPageToken: null,
  loadingOlder: false,
  errorCode: null,
  historyErrorCode: null,
  cached: false,
  revision: 0,
});
