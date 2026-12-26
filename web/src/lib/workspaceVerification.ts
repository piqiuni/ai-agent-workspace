import { ApiError, type Host, type PathMapping, type Workspace } from './api';
import type { Translator } from '../i18n/store';
import type { MessageKey } from '../i18n/types';
import { canonicalWorkspacePath } from './workspaceIdentity';

export type WorkspaceVerificationTone = 'ok' | 'warn' | 'bad' | 'idle';

export type WorkspaceVerificationState =
  | PathMapping['state']
  | 'missing_path'
  | 'verified_on_other_host'
  | 'host_offline'
  | 'mapping_conflict'
  | 'verifying'
  | 'unsupported'
  | 'missing_host'
  | 'disabled';

export interface WorkspaceVerificationView {
  state: WorkspaceVerificationState;
  tone: WorkspaceVerificationTone;
  label: string;
  detail: string | null;
  canVerify: boolean;
  reasonCode: string | null;
  verifiedHostName?: string | null;
}

export interface WorkspaceLocalRootView {
  state: 'value' | 'remote' | 'unmapped';
  value: string | null;
}

export interface WorkspaceVerificationOptions {
  t?: Translator['t'];
  verifying?: boolean;
  allWorkspaces?: readonly Workspace[];
  hosts?: readonly Host[];
}

type Translate = Translator['t'];

function copy(
  t: Translate | undefined,
  key: MessageKey,
  fallback: string,
  vars?: Record<string, string | number>,
): string {
  if (t) return t(key, vars);
  if (!vars) return fallback;
  return fallback.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match,
  );
}

export function isHostOnlineForWorkspaceVerify(host: Host | undefined): boolean {
  if (!host) return false;
  if (host.enabled === false || host.status === 'disabled') return false;
  if (host.status === 'offline' || host.status === 'auth-required') return false;
  if (host.kind === 'local') return true;
  if (host.kind === 'ssh') {
    return host.status === 'online' || host.hostReachable === true;
  }
  return false;
}

export function isWorkspaceRetryState(state: WorkspaceVerificationState): boolean {
  return state === 'failed' || state === 'missing_path';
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

function comparableRootsMatch(left: string, right: string): boolean {
  const normalizedLeft = canonicalWorkspacePath(left).replace(/\/+/g, '/');
  const normalizedRight = canonicalWorkspacePath(right).replace(/\/+/g, '/');
  return normalizedLeft !== '' && normalizedLeft === normalizedRight;
}

function verifiedWorkspaceOnAnotherHost(
  workspace: Workspace,
  options: WorkspaceVerificationOptions,
): { hostId: string; hostName: string } | null {
  const context = workspace.verificationContext;
  if (context?.state === 'verified_on_other_host' && context.verifiedHostId) {
    return {
      hostId: context.verifiedHostId,
      hostName: context.verifiedHostName ?? context.verifiedHostId,
    };
  }
  const match = (options.allWorkspaces ?? []).find(
    (entry) =>
      entry.hostId !== workspace.hostId &&
      entry.verification?.state === 'verified' &&
      comparableRootsMatch(entry.cwd, workspace.cwd),
  );
  if (!match) return null;
  return {
    hostId: match.hostId,
    hostName:
      options.hosts?.find((host) => host.id === match.hostId)?.name ?? match.hostId,
  };
}

function hostUnavailableView(
  host: Host,
  mapping: PathMapping | null | undefined,
  t: Translate | undefined,
): WorkspaceVerificationView {
  const hostLabel = host.kind === 'ssh' ? 'SSH Host' : 'Host';
  if (host.status === 'auth-required') {
    return {
      state: 'host_offline',
      tone: 'warn',
      label: copy(t, 'common.workspaceStatus.hostAuthRequired', 'Host sign-in required'),
      detail: copy(
        t,
        'common.workspaceStatus.hostAuthRequiredDetail',
        `${hostLabel} requires sign-in. Sign in to it, then run Verify path.`,
        { host: host.name },
      ),
      canVerify: false,
      reasonCode: 'host_auth_required',
    };
  }
  const lastVerified = mapping?.state === 'verified';
  return {
    state: 'host_offline',
    tone: 'warn',
    label: copy(t, 'common.workspaceStatus.hostOffline', 'Host offline'),
    detail: lastVerified
      ? copy(
          t,
          'common.workspaceStatus.lastVerifiedOffline',
          `Last verified result; ${hostLabel} is offline. Reconnect it, then refresh.`,
          { host: host.name },
        )
      : copy(
          t,
          'common.workspaceStatus.hostOfflineDetail',
          `${hostLabel} is offline. Reconnect it, then run Verify path.`,
          { host: host.name },
        ),
    canVerify: false,
    reasonCode: 'host_offline',
  };
}

/**
 * Describe the persisted adapter result and additive cross-Host context. This
 * never upgrades a mapping: only a verified adapter mapping yields `verified`.
 */
export function describeWorkspaceVerification(
  host: Host | undefined,
  workspace: Workspace,
  options: WorkspaceVerificationOptions = {},
): WorkspaceVerificationView {
  const { t } = options;
  if (!host) {
    return {
      state: 'missing_host',
      tone: 'bad',
      label: copy(t, 'common.workspaceStatus.missingHost', 'Host missing'),
      detail: copy(
        t,
        'common.workspaceStatus.missingHostDetail',
        'This workspace references a Host that is not available to your account.',
      ),
      canVerify: false,
      reasonCode: 'missing_host',
    };
  }

  if (host.kind === 'ws' || host.kind === 'agent') {
    const kind = host.kind === 'ws' ? 'WS' : 'Agent';
    return {
      state: 'unsupported',
      tone: 'warn',
      label: copy(t, 'common.workspaceStatus.unsupported', 'Unsupported'),
      detail: copy(
        t,
        'common.workspaceStatus.unsupportedDetail',
        `${kind} Hosts do not report verified workspace paths.`,
        { kind },
      ),
      canVerify: false,
      reasonCode: 'host_kind_unsupported',
    };
  }

  if (host.enabled === false || host.status === 'disabled') {
    return {
      state: 'disabled',
      tone: 'warn',
      label: copy(t, 'common.workspaceStatus.disabled', 'Host disabled'),
      detail: copy(
        t,
        'common.workspaceStatus.disabledDetail',
        'Enable this Host before verifying its path.',
      ),
      canVerify: false,
      reasonCode: 'host_disabled',
    };
  }

  const mapping = workspace.verification;
  const contextState = workspace.verificationContext?.state;
  const reasonCode =
    workspace.verificationContext?.reasonCode ?? mapping?.errorCode ?? null;
  const hostUnavailable =
    host.status === 'offline' || host.status === 'auth-required';
  if (options.verifying) {
    return {
      state: 'verifying',
      tone: 'idle',
      label: copy(t, 'common.workspaceStatus.verifying', 'Verifying...'),
      detail: copy(
        t,
        'common.workspaceStatus.verifyingDetail',
        'Asking {host} to inspect this Workspace root.',
        { host: host.name },
      ),
      canVerify: false,
      reasonCode,
    };
  }
  if (hostUnavailable) return hostUnavailableView(host, mapping, t);

  if (
    contextState === 'mapping_conflict' ||
    (mapping && mapping.hostId !== workspace.hostId)
  ) {
    return {
      state: 'mapping_conflict',
      tone: 'bad',
      label: copy(t, 'common.workspaceStatus.mappingConflict', 'Mapping conflict'),
      detail: copy(
        t,
        'common.workspaceStatus.mappingConflictDetail',
        'This Workspace binding is inconsistent. Remove it here and add it again on the correct Host.',
      ),
      canVerify: false,
      reasonCode: reasonCode ?? 'mapping_conflict',
    };
  }

  const otherHost = verifiedWorkspaceOnAnotherHost(workspace, options);
  if (contextState === 'verified_on_other_host' || (!mapping && otherHost)) {
    const verifiedHostName =
      otherHost?.hostName ?? workspace.verificationContext?.verifiedHostName;
    return {
      state: 'verified_on_other_host',
      tone: 'warn',
      label: copy(
        t,
        'common.workspaceStatus.verifiedOnOtherHost',
        'Verified on another Host',
      ),
      detail: copy(
        t,
        'common.workspaceStatus.verifiedOnOtherHostDetail',
        'This path is already verified on {host}. Remove this binding or add the path on that Host instead.',
        { host: verifiedHostName ?? 'another Host' },
      ),
      canVerify: true,
      reasonCode: reasonCode ?? 'verified_on_other_host',
      verifiedHostName: verifiedHostName ?? null,
    };
  }

  if (mapping?.state === 'verified') {
    if (!mapping.hostRoot) {
      return {
        state: 'mapping_conflict',
        tone: 'bad',
        label: copy(t, 'common.workspaceStatus.mappingConflict', 'Mapping conflict'),
        detail: copy(
          t,
          'common.workspaceStatus.mappingConflictDetail',
          'This Workspace binding is inconsistent. Remove it here and add it again on the correct Host.',
        ),
        canVerify: true,
        reasonCode: 'verified_root_missing',
      };
    }
    return {
      state: 'verified',
      tone: 'ok',
      label: copy(t, 'common.workspaceStatus.verified', 'Verified'),
      detail: null,
      canVerify: true,
      reasonCode: null,
    };
  }

  if (
    contextState === 'missing_path' ||
    (mapping?.state === 'failed' &&
      (mapping.errorCode === 'path_unverified' ||
        mapping.errorCode === 'invalid_path'))
  ) {
    return {
      state: 'missing_path',
      tone: 'bad',
      label: copy(t, 'common.workspaceStatus.missingPath', 'Path not found'),
      detail: copy(
        t,
        'common.workspaceStatus.missingPathDetail',
        'The directory does not exist or cannot be accessed on this Host. Fix the path, remove this binding, or add it on the correct Host.',
      ),
      canVerify: true,
      reasonCode: reasonCode ?? 'path_unverified',
    };
  }

  if (
    mapping?.errorCode === 'host_auth_required' ||
    (contextState === 'host_offline' && reasonCode === 'host_auth_required')
  ) {
    return {
      state: 'host_offline',
      tone: 'warn',
      label: copy(t, 'common.workspaceStatus.hostAuthRequired', 'Host sign-in required'),
      detail: copy(
        t,
        'common.workspaceStatus.hostAuthRequiredDetail',
        '{host} requires sign-in. Sign in to it, then run Verify path.',
        { host: host.name },
      ),
      canVerify: isHostOnlineForWorkspaceVerify(host),
      reasonCode: 'host_auth_required',
    };
  }

  if (contextState === 'host_offline' || mapping?.errorCode === 'host_offline') {
    return {
      state: 'host_offline',
      tone: 'warn',
      label: copy(t, 'common.workspaceStatus.hostOffline', 'Host offline'),
      detail: copy(
        t,
        'common.workspaceStatus.hostOfflineDetail',
        '{host} is offline. Reconnect it, then run Verify path.',
        { host: host.name },
      ),
      canVerify: isHostOnlineForWorkspaceVerify(host),
      reasonCode: 'host_offline',
    };
  }

  if (
    mapping?.errorCode === 'permission_denied' ||
    (contextState === 'failed' && reasonCode === 'permission_denied')
  ) {
    return {
      state: 'failed',
      tone: 'bad',
      label: copy(t, 'common.workspaceStatus.permissionDenied', 'Permission denied'),
      detail: copy(
        t,
        'common.workspaceStatus.permissionDeniedDetail',
        'This Host denied access to the directory. Check folder permissions, then retry.',
      ),
      canVerify: true,
      reasonCode: 'permission_denied',
    };
  }

  if (mapping?.state === 'failed' || contextState === 'failed') {
    return {
      state: 'failed',
      tone: 'bad',
      label: copy(t, 'common.workspaceStatus.failed', 'Verification failed'),
      detail: copy(
        t,
        'common.workspaceStatus.failedDetail',
        'The Host could not confirm this root. Check connectivity and permissions, then retry.',
      ),
      canVerify: true,
      reasonCode: reasonCode ?? 'verification_failed',
    };
  }

  return {
    state: 'unverified',
    tone: 'idle',
    label: copy(t, 'common.workspaceStatus.unverified', 'Unverified'),
    detail: copy(
      t,
      'common.workspaceStatus.unverifiedDetail',
      'Will verify automatically on first use, or click Verify path now.',
    ),
    canVerify: true,
    reasonCode,
  };
}

/**
 * Localize a snapshot returned by the preview endpoint or the rail tree
 * without reconstructing or upgrading its persisted mapping state.
 */
export function describeWorkspaceVerificationSnapshot(
  state: string | null | undefined,
  context:
    | NonNullable<Workspace['verificationContext']>
    | null
    | undefined,
  t?: Translate,
  hostName?: string,
): WorkspaceVerificationView {
  const effective = context?.state ?? state ?? 'unverified';
  const reasonCode = context?.reasonCode ?? null;
  const make = (
    key: WorkspaceVerificationState,
    tone: WorkspaceVerificationTone,
    labelKey: MessageKey,
    labelFallback: string,
    detail: string | null,
    detailKey?: MessageKey,
    detailVars?: Record<string, string | number>,
  ): WorkspaceVerificationView => ({
    state: key,
    tone,
    label: copy(t, labelKey, labelFallback),
    detail:
      detailKey !== undefined
        ? copy(t, detailKey, detail ?? '', detailVars)
        : detail,
    canVerify:
      key !== 'verified' &&
      key !== 'verifying' &&
      key !== 'host_offline' &&
      key !== 'mapping_conflict' &&
      key !== 'disabled' &&
      key !== 'unsupported' &&
      key !== 'missing_host',
    reasonCode,
    verifiedHostName: context?.verifiedHostName ?? null,
  });
  switch (effective) {
    case 'verified':
      return make('verified', 'ok', 'common.workspaceStatus.verified', 'Verified', null);
    case 'verifying':
      return make(
        'verifying',
        'idle',
        'common.workspaceStatus.verifying',
        'Verifying...',
        null,
        'common.workspaceStatus.verifyingDetail',
        { host: hostName ?? 'Host' },
      );
    case 'missing_path':
      return make(
        'missing_path',
        'bad',
        'common.workspaceStatus.missingPath',
        'Path not found',
        null,
        'common.workspaceStatus.missingPathDetail',
      );
    case 'verified_on_other_host':
      return make(
        'verified_on_other_host',
        'warn',
        'common.workspaceStatus.verifiedOnOtherHost',
        'Verified on another Host',
        null,
        'common.workspaceStatus.verifiedOnOtherHostDetail',
        { host: context?.verifiedHostName ?? context?.verifiedHostId ?? 'another Host' },
      );
    case 'host_offline':
      if (reasonCode === 'host_auth_required') {
        return make(
          'host_offline',
          'warn',
          'common.workspaceStatus.hostAuthRequired',
          'Host sign-in required',
          null,
          'common.workspaceStatus.hostAuthRequiredDetail',
          { host: hostName ?? context?.verifiedHostName ?? 'Host' },
        );
      }
      return make(
        'host_offline',
        'warn',
        'common.workspaceStatus.hostOffline',
        'Host offline',
        null,
        'common.workspaceStatus.hostOfflineDetail',
        { host: hostName ?? context?.verifiedHostName ?? 'Host' },
      );
    case 'mapping_conflict':
      return make(
        'mapping_conflict',
        'bad',
        'common.workspaceStatus.mappingConflict',
        'Mapping conflict',
        null,
        'common.workspaceStatus.mappingConflictDetail',
      );
    case 'failed':
      if (reasonCode === 'permission_denied') {
        return make(
          'failed',
          'bad',
          'common.workspaceStatus.permissionDenied',
          'Permission denied',
          null,
          'common.workspaceStatus.permissionDeniedDetail',
        );
      }
      return make(
        'failed',
        'bad',
        'common.workspaceStatus.failed',
        'Verification failed',
        null,
        'common.workspaceStatus.failedDetail',
      );
    case 'disabled':
      return make(
        'disabled',
        'warn',
        'common.workspaceStatus.disabled',
        'Host disabled',
        null,
        'common.workspaceStatus.disabledDetail',
      );
    case 'unsupported':
      return make(
        'unsupported',
        'warn',
        'common.workspaceStatus.unsupported',
        'Unsupported',
        null,
        'common.workspaceStatus.unsupportedDetail',
        { kind: 'WS' },
      );
    case 'missing_host':
      return make(
        'missing_host',
        'bad',
        'common.workspaceStatus.missingHost',
        'Host missing',
        null,
        'common.workspaceStatus.missingHostDetail',
      );
    default:
      return make(
        'unverified',
        'idle',
        'common.workspacePreview.unverified',
        'Path not verified',
        null,
        'common.workspacePreview.unverifiedHint',
      );
  }
}

export interface WorkspaceLaunchGate {
  blocked: boolean;
  autoVerify: boolean;
  message: string | null;
}

/**
 * A session that names a Workspace must have a verified Host mapping before the
 * provider starts. When the Workspace is simply `unverified` on an online local
 * or SSH Host, the launch flow verifies it transparently (`autoVerify: true`)
 * rather than blocking with a manual prerequisite gate; genuine errors remain
 * fail-closed (`blocked: true`).
 */
export function workspaceLaunchGate(
  host: Host | undefined,
  workspace: Workspace | null,
  options: WorkspaceVerificationOptions = {},
): WorkspaceLaunchGate {
  if (!workspace) return { blocked: false, autoVerify: false, message: null };
  const view = describeWorkspaceVerification(host, workspace, options);
  if (view.state === 'verified') {
    return { blocked: false, autoVerify: false, message: null };
  }
  const canAutoVerifyNow =
    isHostOnlineForWorkspaceVerify(host) &&
    (view.state === 'unverified' ||
      view.state === 'verifying' ||
      (view.state === 'host_offline' && view.canVerify));
  if (canAutoVerifyNow) {
    return { blocked: false, autoVerify: true, message: null };
  }
  if (options.t) {
    return {
      blocked: true,
      autoVerify: false,
      message: options.t('common.workspaceLaunch.blocked', {
        reason: view.detail ? `${view.label}: ${view.detail}` : view.label,
      }),
    };
  }
  const reason = view.detail ? `${view.label}: ${view.detail}` : view.label;
  return {
    blocked: true,
    autoVerify: false,
    message: `This Workspace is not ready for a session on this Host (${reason}).`,
  };
}

const WORKSPACE_ERROR_FALLBACKS: Partial<Record<MessageKey, string>> = {
  'common.workspaceError.pathUnverified':
    'This path is not verified on this Host. Open the Workspace preview to verify it, or remove the binding.',
  'common.workspaceError.mappingMissing':
    'This Workspace has no Host verification mapping yet. Run Verify path.',
  'common.workspaceError.wrongHost':
    'This path is outside the verified scope of this Host. Check the Workspace binding.',
  'common.workspaceError.permissionDenied':
    'Permission denied accessing this directory on the Host. Check folder permissions and retry.',
  'common.workspaceError.hostAuthRequired':
    'Host authentication is required. Sign in or refresh credentials, then retry.',
  'common.workspaceError.hostOffline':
    'The Host is offline. Reconnect it and refresh Workspace state.',
  'common.workspaceError.missingPath':
    'The directory does not exist or is not a valid absolute path on this Host.',
  'common.workspaceError.platform':
    'The Host path platform or case rules are not known yet. Verify it again.',
  'common.workspaceError.notFound': 'The Workspace or Host no longer exists.',
  'common.workspaceError.conflict':
    'Workspace state changed during verification. Refresh and try again.',
  'common.workspaceError.hostDisabled':
    'This Host is disabled. Enable it before verifying or using the Workspace.',
};

export function isWorkspaceScopeError(cause: unknown): boolean {
  return (
    (cause instanceof ApiError &&
      (cause.code === 'path_unverified' ||
        cause.code === 'path_mapping_missing' ||
        cause.code === 'path_outside_scope' ||
        cause.code === 'permission_denied' ||
        cause.code === 'host_auth_required' ||
        cause.code === 'host_offline' ||
        cause.code === 'invalid_path' ||
        cause.code === 'platform_unknown' ||
        cause.code === 'platform_unsupported')) ||
    (cause instanceof Error &&
      /workspace root has not been verified on this Host/i.test(cause.message))
  );
}

/**
 * Never present raw server path-scope strings such as "workspace root has not
 * been verified on this Host". Known codes map to localized recovery copy;
 * unknown failures use the caller's localized fallback.
 */
export function localizedWorkspaceError(
  cause: unknown,
  t: Translate | undefined,
  fallbackKey: MessageKey = 'common.workspacePreview.error',
): string {
  const code =
    cause instanceof ApiError && typeof cause.code === 'string' ? cause.code : null;
  const rawUnverifiedMessage =
    cause instanceof Error &&
    /workspace root has not been verified on this Host/i.test(cause.message);
  const disabled =
    cause instanceof ApiError && cause.payload?.kind === 'disabled';
  const key: MessageKey | null = disabled
    ? 'common.workspaceError.hostDisabled'
    : code === 'permission_denied'
      ? 'common.workspaceError.permissionDenied'
      : code === 'host_auth_required'
        ? 'common.workspaceError.hostAuthRequired'
        : code === 'path_unverified' || rawUnverifiedMessage
          ? 'common.workspaceError.pathUnverified'
          : code === 'path_mapping_missing'
            ? 'common.workspaceError.mappingMissing'
            : code === 'path_outside_scope'
              ? 'common.workspaceError.wrongHost'
              : code === 'host_offline'
                ? 'common.workspaceError.hostOffline'
                : code === 'invalid_path' || code === 'validation_failed'
                  ? 'common.workspaceError.missingPath'
                  : code === 'platform_unknown' || code === 'platform_unsupported'
                    ? 'common.workspaceError.platform'
                    : code === 'not_found'
                      ? 'common.workspaceError.notFound'
                      : code === 'conflict'
                        ? 'common.workspaceError.conflict'
                        : null;
  if (key) {
    return t ? t(key) : WORKSPACE_ERROR_FALLBACKS[key] ?? 'Workspace operation failed.';
  }
  return t ? t(fallbackKey) : 'Workspace operation failed.';
}
