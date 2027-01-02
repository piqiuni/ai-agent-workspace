import type { HostErrorKind } from "../probe.js";
import type { CodexAppServerCompatibilityReport } from "../codexAppServerCompatibility.js";
import type { Notification, ServerRequest } from "./transport.js";

export type HostStatus = "unknown" | "online" | "offline" | "auth-required";

export interface HostState {
  status: HostStatus;
  lastSeenAt: number | null;
  lastAttemptAt: number | null;
  lastErrorAt: number | null;
  errorKind: HostErrorKind | null;
  error: string | null;
  serverVersion: string | null;
  codexHome: string | null;
  providerCompatibility: CodexAppServerCompatibilityReport | null;
}

export type HostEvent = Notification | ServerRequest;

/**
 * Transport-level result of answering a pending server request. `accepted`
 * means the frame was written to the live transport, not that the Provider
 * executed or confirmed the requested action.
 */
export type RequestResponseOutcome = "accepted" | "stale" | "outcome_unknown";

export interface PendingRequest extends ServerRequest {
  id: string;
  hostId: string;
  userId: string;
  at: number;
}
