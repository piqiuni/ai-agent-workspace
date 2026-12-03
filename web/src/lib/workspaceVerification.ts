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

export interface WorkspaceLocalRootView {
  state: 'value' | 'remote' | 'unmapped';
  value: string | null;
}

/**
 * `localRoot` is Gateway-local metadata, so only a verified mapping on a local
 * Host may present a value. Remote Hosts state that the field does not apply;
 * an unverified local mapping has no confirmed root to show.
 */
export function describeWorkspaceLocalRoot(
  host: Host | undefined,
  workspace: Workspace,
): WorkspaceLocalRootView {
  if (host && host.kind !== 'local') {
    return { state: 'remote', value: null };
  }
  const mapping = workspace.verification;
  const value = mapping?.state === 'verified' ? mapping.localRoot : null;
  return value ? { state: 'value', value } : { state: 'unmapped', value: null };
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

  const hostUnavailable = host.status === 'offline' || host.status === 'auth-required';
  const hostLabel = host.kind === 'ssh' ? 'SSH Host' : 'Host';
  const mapping = workspace.verification;
  if (!mapping) {
    if (hostUnavailable) {
      return {
        state: 'unverified',
        tone: 'warn',
        label: host.status === 'offline' ? 'Host offline' : 'Host sign-in required',
        detail:
          host.status === 'offline'
            ? `${hostLabel} is offline. Reconnect it, then run Verify workspace.`
            : `${hostLabel} requires sign-in. Sign in to it, then run Verify workspace.`,
        canVerify: false,
      };
    }
    return {
      state: 'unverified',
      tone: 'idle',
      label: 'Unverified',
      detail: null,
      canVerify: true,
    };
  }

  if (mapping.state === 'verified') {
    return {
      state: 'verified',
      tone: 'ok',
      label: 'Verified',
      detail: hostUnavailable
        ? `Last verified result; ${hostLabel} is ${host.status}.`
        : null,
      canVerify: !hostUnavailable,
    };
  }

  if (mapping.state === 'failed') {
    const code = mapping.errorCode ? `${mapping.errorCode}: ` : '';
    return {
      state: 'failed',
      tone: 'bad',
      label: 'Failed',
      detail: mapping.error ? `${code}${mapping.error}` : mapping.errorCode,
      canVerify: !hostUnavailable,
    };
  }

  return {
    state: 'unverified',
    tone: hostUnavailable ? 'warn' : 'idle',
    label: 'Unverified',
    detail: mapping.error,
    canVerify: !hostUnavailable,
  };
}

export interface WorkspaceLaunchGate {
  blocked: boolean;
  message: string | null;
}

/**
 * A session that names a Workspace is rejected by the Host unless that
 * Workspace has a verified path mapping. Surface that before submit instead of
 * letting the only failure appear after the dialog has collected every choice.
 */
export function workspaceLaunchGate(
  host: Host | undefined,
  workspace: Workspace | null,
): WorkspaceLaunchGate {
  if (!workspace) return { blocked: false, message: null };
  const view = describeWorkspaceVerification(host, workspace);
  if (view.state === 'verified') return { blocked: false, message: null };
  const reason = view.detail ? `${view.label}: ${view.detail}` : view.label;
  return {
    blocked: true,
    message: `This Workspace is not ready for a session on this Host (${reason}).`,
  };
}
