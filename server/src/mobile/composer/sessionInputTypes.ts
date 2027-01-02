import type { ProtocolErrorCode } from "@sovrel/mobile-contracts";

import type { ProviderId } from "../../contracts.js";
import type { HostRow } from "../../db.js";
import type { SessionImageAttachment } from "../../sessions/imagePayload.js";

export interface SessionInputTarget {
  readonly provider: ProviderId;
  readonly nativeId: string;
  readonly threadId: string;
}

export interface ClaudeSessionInputContext {
  userId: string;
  host: HostRow;
  target: SessionInputTarget;
  sessionId: string;
  nativeId: string;
  body: Record<string, unknown>;
  images?: SessionImageAttachment[];
  signal?: AbortSignal;
}

export interface ClaudeSessionInputHandler {
  sendMessage: (
    context: ClaudeSessionInputContext,
  ) => Promise<Record<string, unknown>>;
  interrupt?: (
    context: ClaudeSessionInputContext,
  ) => Promise<Record<string, unknown>>;
}

export interface SessionInputFailure {
  readonly ok: false;
  readonly status: number;
  readonly error: string;
  readonly code: string;
  readonly operationId?: string;
  readonly protocolCode?: ProtocolErrorCode;
  readonly protocolMessageKey?: string;
  readonly responseBody?: Record<string, unknown>;
}

export type SessionInputExecutionResult =
  | { readonly ok: true; readonly payload: Record<string, unknown> }
  | SessionInputFailure;

export interface SessionMessageInput {
  readonly userId: string;
  readonly host: HostRow;
  readonly target: SessionInputTarget;
  readonly body: Record<string, unknown>;
  readonly signal: AbortSignal;
  /** Stable Provider input identity used by cross-host delivery correlation. */
  readonly clientMessageId?: string;
  /** Revalidates the target immediately before a Provider write. */
  readonly beforeWrite?: () => void;
}

export interface SessionInterruptInput {
  readonly userId: string;
  readonly host: HostRow;
  readonly target: SessionInputTarget;
  readonly body: Record<string, unknown>;
  /** Revalidates the target immediately before a Provider interrupt. */
  readonly beforeWrite?: () => void;
}
