import {
  api,
  type Host,
  type Workspace,
} from '../../lib/api';
import type { Dispatch, SetStateAction } from 'react';
import {
  claudeDetailFor,
  claudeSetupFor,
  claudeTerminalReadiness,
  type ClaudeSetupState,
  type ClaudeTerminalReadiness,
  type ClaudeTranscriptDetail,
} from '../../lib/claudeTerminalReadiness';
import {
  capabilityBoundToHost,
  type BoundCapabilityDescriptor,
} from '../../lib/providerCapability';
import { useT } from '../../i18n/store';
import { messageOf } from './sessionEvents';

export interface ClaudeWorkspaceController {
  readiness: ClaudeTerminalReadiness | null;
  workspaceBusy: boolean;
  workspaceError: string;
  prepareWorkspace: () => Promise<void>;
}

export function useClaudeWorkspace({
  claudeDetail,
  claudeCapability,
  claudeSetup,
  selectedHostId,
  selectedSessionId,
  selectedClaude,
  selectedHost,
  workspaces,
  setWorkspaces,
  setClaudeSetup,
}: {
  claudeDetail: ClaudeTranscriptDetail | null;
  claudeCapability: BoundCapabilityDescriptor | undefined;
  claudeSetup: ClaudeSetupState | null;
  selectedHostId: string | null;
  selectedSessionId: string | null;
  selectedClaude: boolean;
  selectedHost: Host | null;
  workspaces: Workspace[];
  setWorkspaces: Dispatch<SetStateAction<Workspace[]>>;
  setClaudeSetup: (
    update: ClaudeSetupState | null,
  ) => void;
}): ClaudeWorkspaceController {
  const { t } = useT();
  // UI hint only: the Claude PTY route re-resolves the verified Workspace and
  // real path before accepting input, so this never grants authority. Readiness
  // waits for the transcript detail for this exact Host+session; an indexed
  // session's cached cwd is not evidence that the detail loaded.
  const descriptor = capabilityBoundToHost(claudeCapability, selectedHostId);
  const claudeScopeKey =
    selectedHostId && selectedSessionId
      ? `${selectedHostId}:${selectedSessionId}`
      : null;
  const transcript = claudeDetailFor(
    claudeDetail,
    selectedHostId,
    selectedSessionId,
  );
  const readiness =
    selectedClaude && descriptor !== undefined && transcript
      ? claudeTerminalReadiness({
          descriptor,
          hostKind: selectedHost?.kind ?? null,
          hostId: selectedHostId,
          sessionCwd: transcript.cwd,
          workspaces,
        })
      : null;
  const setupHere = claudeSetupFor(claudeSetup, claudeScopeKey);

  const prepareWorkspace = async () => {
    if (
      !selectedHostId ||
      !claudeScopeKey ||
      setupHere?.busy ||
      !readiness?.cwd
    ) {
      return;
    }
    const key = claudeScopeKey;
    const cwd = readiness.cwd;
    setClaudeSetup({ key, busy: true, error: '' });
    try {
      const workspaceId =
        (readiness.action === 'verify' ? readiness.workspace?.id : null) ??
        (await api.createWorkspace({ hostId: selectedHostId, cwd })).workspace.id;
      const result = await api.verifyWorkspace(workspaceId);
      setWorkspaces((current) =>
        current.some((entry) => entry.id === result.workspace.id)
          ? current.map((entry) =>
              entry.id === result.workspace.id ? result.workspace : entry,
            )
          : [...current, result.workspace],
      );
      setClaudeSetup({ key, busy: false, error: '' });
    } catch (cause) {
      setClaudeSetup({
        key,
        busy: false,
        error: messageOf(cause, t('console.error.prepareClaude')),
      });
      // Registration or verification may have persisted a row before failing;
      // refresh so the next action targets the server's current state.
      try {
        const refreshed = await api.workspaces();
        setWorkspaces(refreshed.workspaces);
      } catch {
        /* keep the action error */
      }
    }
  };

  return {
    readiness,
    workspaceBusy: Boolean(setupHere?.busy),
    workspaceError: setupHere?.error ?? '',
    prepareWorkspace,
  };
}
