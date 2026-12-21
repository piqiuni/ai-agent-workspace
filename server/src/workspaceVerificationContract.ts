export const WORKSPACE_VERIFICATION_CONTEXT_STATES = [
  "verified",
  "unverified",
  "missing_path",
  "verified_on_other_host",
  "host_offline",
  "mapping_conflict",
  "failed",
  "disabled",
  "unsupported",
  "missing_host",
] as const;
export type WorkspaceVerificationContextState =
  (typeof WORKSPACE_VERIFICATION_CONTEXT_STATES)[number];

/**
 * Additive, user-facing verification context for one Workspace row. The
 * persisted `verification` object remains the Host adapter's authoritative
 * mapping; this context only explains how that mapping relates to the current
 * Host and same-root Workspaces on other Hosts.
 */
export interface WorkspaceVerificationContext {
  state: WorkspaceVerificationContextState;
  reasonCode: string | null;
  verifiedHostId: string | null;
  verifiedHostName: string | null;
  conflictingWorkspaceId: string | null;
}
