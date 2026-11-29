import type { Host, PathMapping, Workspace } from './api';

export type WorkspaceVerificationTone = 'ok' | 'warn' | 'bad' | 'idle';

export type WorkspaceVerificationState =
  | PathMapping['state']
  | 'unsupported'
  | 'missing_host'
  | 'disabled';

export interface WorkspaceVerificationView {
  state: WorkspaceVerificationState;
  tone: WorkspaceVerificationTone;
  label: string;
  detail: string | null;
  canVerify: boolean;
}

/**
 * Describe the persisted adapter result without deriving any new path
 * authority. Only the Host kind and the mapping returned by `/api/workspaces`
 * decide whether this UI can offer a verification request.
 */
export function describeWorkspaceVerification(
  host: Host | undefined,
  workspace: Workspace,
): WorkspaceVerificationView {
  if (!host) {
    return {
      state: 'missing_host',
      tone: 'bad',
      label: 'Host missing',
      detail: 'This workspace references a Host that is not available to your account.',
      canVerify: false,
    };
  }

  if (host.kind === 'ws' || host.kind === 'agent') {
    const label = host.kind === 'ws' ? 'WS' : 'Agent';
    return {
      state: 'unsupported',
      tone: 'warn',
      label: 'Unsupported',
      detail: `${label} Hosts do not report verified workspace paths.`,
      canVerify: false,
    };
  }

  if (host.enabled === false || host.status === 'disabled') {
    return {
      state: 'disabled',
      tone: 'warn',
      label: 'Host disabled',
      detail: 'Enable this Host before verifying its path.',
      canVerify: false,
    };
  }

  const mapping = workspace.verification;
  if (!mapping) {
    return {
      state: 'unverified',
      tone: host.status === 'offline' || host.status === 'auth-required' ? 'warn' : 'idle',
      label: 'Unverified',
      detail:
        host.kind === 'ssh' && (host.status === 'offline' || host.status === 'auth-required')
          ? `SSH Host is ${host.status}; verification will run when it reconnects.`
          : null,
      canVerify: true,
    };
  }

  if (mapping.state === 'verified') {
    return {
      state: 'verified',
      tone: 'ok',
      label: 'Verified',
      detail: null,
      canVerify: true,
    };
  }

  if (mapping.state === 'failed') {
    const code = mapping.errorCode ? `${mapping.errorCode}: ` : '';
    return {
      state: 'failed',
      tone: 'bad',
      label: 'Failed',
      detail: mapping.error ? `${code}${mapping.error}` : mapping.errorCode,
      canVerify: true,
    };
  }

  return {
    state: 'unverified',
    tone: 'idle',
    label: 'Unverified',
    detail: mapping.error,
    canVerify: true,
  };
}
