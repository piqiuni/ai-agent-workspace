import type { Dispatch, SetStateAction } from 'react';
import type {
  AcpConfigOption,
  AcpUsage,
  AgySwarmSnapshot,
  AgySwarmSummary,
  AgySwarmUpdateEvent,
  ApprovalEvent,
  SessionStatus,
  SessionSummary,
} from '../../lib/api';
import type { SessionOpenProgress } from '../../lib/sessionOpenLifecycle';
import type { StreamPhase } from '../../lib/sse';
import type { TranscriptStore, TurnView } from '../../lib/transcriptStore';
import type { SessionStreamRef } from '../../lib/sessionStream';
import type { BoundCapabilityDescriptor } from '../../lib/providerCapability';
import type {
  ClaudeSetupState,
  ClaudeTranscriptDetail,
} from '../../lib/claudeTerminalReadiness';

export interface UseSessionStreamOptions {
  store: TranscriptStore;
  streamRef: SessionStreamRef | null;
  tabSessionsByHost: Map<string, SessionSummary[]>;
  selectedHostId: string | null;
  selectedClaude: boolean;
  streamRetryKey: number;
  markReadSession: (key: string) => void;
  markIndexedSessionRead: (hostId: string, indexed: SessionSummary) => void;
  patchSessionSummary: (
    hostId: string,
    sessionId: string,
    next: SessionSummary,
  ) => void;
  patchSessionStatus: (
    hostId: string,
    sessionId: string,
    status: SessionStatus,
  ) => void;
  patchSessionSwarmSummary?: (
    hostId: string,
    sessionId: string,
    swarmSummary: AgySwarmSummary | null,
  ) => void;
  setSession: Dispatch<SetStateAction<SessionSummary | null>>;
  setRunningStarts: Dispatch<SetStateAction<Map<string, number | null>>>;
  setError: Dispatch<SetStateAction<string>>;
}

export interface SessionStreamController {
  structure: TurnView[];
  streamPhase: StreamPhase;
  streamAttempt: number;
  sessionOpen: SessionOpenProgress;
  approvals: ApprovalEvent[];
  acpUsage: AcpUsage | null;
  acpConfigOptions: AcpConfigOption[];
  swarmEvent: AgySwarmUpdateEvent | null;
  swarmSnapshot: AgySwarmSnapshot | null;
  sessionLoading: boolean;
  hasServerOlder: boolean;
  loadingOlderHistory: boolean;
  loadFullHistory: () => Promise<void>;
  claudeCapability: BoundCapabilityDescriptor | undefined;
  claudeDetail: ClaudeTranscriptDetail | null;
  claudeSetup: ClaudeSetupState | null;
  removeApproval: (approvalId: string) => void;
  reloadClaudeCapability: () => void;
  setAcpConfigOptions: Dispatch<SetStateAction<AcpConfigOption[]>>;
  setClaudeSetup: Dispatch<SetStateAction<ClaudeSetupState | null>>;
}
