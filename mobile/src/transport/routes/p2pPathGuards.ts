import type { AuthState, CandidateState, IceState } from '@sovrel/p2p-transport';
import type {
  P2pAttemptPolicyInput,
  P2pAuthoritySnapshot,
  P2pCapabilityUnavailableCode,
  P2pDiagnosticCode,
  P2pRelayContext,
  P2pStayOnRelayReason,
  ValidatedP2pAttemptPolicy,
} from './p2pPathTypes';

const LOWERCASE_SHA256_HEX = /^[0-9a-f]{64}$/;

export function isLowercaseSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && LOWERCASE_SHA256_HEX.test(value);
}

const CANDIDATE_RANK: Readonly<Record<CandidateState, number>> = Object.freeze({
  not_requested: 0,
  gathering: 1,
  complete: 2,
  failed: 3,
});

const ICE_RANK: Readonly<Record<IceState, number>> = Object.freeze({
  not_started: 0,
  checking: 1,
  connected: 2,
  failed: 3,
  closed: 3,
});

const AUTH_RANK: Readonly<Record<AuthState, number>> = Object.freeze({
  not_started: 0,
  handshaking: 1,
  authenticated: 2,
  failed: 3,
});

export function isCandidateTransitionAllowed(current: CandidateState, next: CandidateState): boolean {
  if (current === 'failed') return next === 'failed';
  return CANDIDATE_RANK[next] >= CANDIDATE_RANK[current];
}

export function isIceTransitionAllowed(current: IceState, next: IceState): boolean {
  if (current === 'failed' || current === 'closed') return next === current;
  return ICE_RANK[next] >= ICE_RANK[current];
}

export function isAuthTransitionAllowed(current: AuthState, next: AuthState): boolean {
  if (current === 'failed') return next === 'failed';
  return AUTH_RANK[next] >= AUTH_RANK[current];
}

export function boundedPositiveInt(value: number | undefined, fallback: number, max: number): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > max) {
    throw new RangeError('p2p_path_controller_option_out_of_range');
  }
  return resolved;
}

export function computeP2pBackoffDelayMs(
  consecutiveFailures: number,
  baseMs: number,
  maxMs: number,
  randomValue: number,
): number {
  const exponent = Math.max(0, Math.min(20, consecutiveFailures - 1));
  const raw = Math.min(maxMs, baseMs * 2 ** exponent);
  const clamped = Number.isFinite(randomValue) ? Math.max(0, Math.min(1, randomValue)) : 0.5;
  return Math.max(1, Math.round(raw * (0.8 + clamped * 0.4)));
}

export function mapCapabilityFailure(
  reason: P2pCapabilityUnavailableCode,
): Readonly<{ reason: P2pStayOnRelayReason; code: P2pDiagnosticCode }> {
  if (reason === 'permission_denied') return { reason: 'permission_denied', code: 'permission_denied' };
  if (reason === 'udp_unavailable') return { reason: 'direct_unavailable', code: 'udp_unavailable' };
  return { reason: 'platform_unsupported', code: reason };
}

export function reasonForP2pErrorCode(code: P2pDiagnosticCode): P2pStayOnRelayReason {
  if (code === 'permission_denied') return 'permission_denied';
  if (code === 'revoked') return 'auth_invalidated';
  if (code === 'kill_switched') return 'kill_switched';
  if (code === 'policy_disabled') return 'policy_disabled';
  if (code === 'cleanup_failed') return 'cleanup_blocked';
  return 'direct_unavailable';
}

export function extractKillGeneration(input: P2pAttemptPolicyInput | unknown): number | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const value = (input as { killGeneration?: unknown }).killGeneration;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function relayContextAuthorityChanged(prev: P2pRelayContext, next: P2pRelayContext): boolean {
  return (
    prev.gatewayId !== next.gatewayId ||
    prev.deviceId !== next.deviceId ||
    prev.gatewayKeyEpoch !== next.gatewayKeyEpoch ||
    prev.deviceKeyEpoch !== next.deviceKeyEpoch ||
    prev.grantRevision !== next.grantRevision ||
    prev.routeGeneration !== next.routeGeneration ||
    prev.capabilitySetDigest !== next.capabilitySetDigest ||
    prev.routeKind !== next.routeKind ||
    prev.relayHealthy !== next.relayHealthy
  );
}

export function mergeAuthorityPatch(
  prev: P2pRelayContext,
  patch: Partial<P2pAuthoritySnapshot>,
): Readonly<{ next: P2pRelayContext; changed: boolean; revoked: boolean; code: P2pDiagnosticCode }> {
  const revoked = patch.revoked === true || prev.revoked === true;
  const next: P2pRelayContext = Object.freeze({
    ...prev,
    revoked,
    gatewayKeyEpoch: patch.gatewayKeyEpoch ?? prev.gatewayKeyEpoch,
    deviceKeyEpoch: patch.deviceKeyEpoch ?? prev.deviceKeyEpoch,
    grantRevision: patch.grantRevision ?? prev.grantRevision,
    routeGeneration: patch.routeGeneration ?? prev.routeGeneration,
    capabilitySetDigest: patch.capabilitySetDigest ?? prev.capabilitySetDigest,
    relayHealthy: patch.relayHealthy ?? prev.relayHealthy,
  });
  const changed =
    revoked ||
    next.gatewayKeyEpoch !== prev.gatewayKeyEpoch ||
    next.deviceKeyEpoch !== prev.deviceKeyEpoch ||
    next.grantRevision !== prev.grantRevision ||
    next.routeGeneration !== prev.routeGeneration ||
    next.capabilitySetDigest !== prev.capabilitySetDigest ||
    next.relayHealthy !== prev.relayHealthy;
  const code: P2pDiagnosticCode = revoked
    ? 'revoked'
    : next.routeGeneration !== prev.routeGeneration
      ? 'route_generation_changed'
      : next.capabilitySetDigest !== prev.capabilitySetDigest
        ? 'capability_digest_changed'
        : 'authority_changed';
  return { next, changed, revoked, code };
}

export function checkP2pStartBarred(input: Readonly<{
  cleanupPoisoned: boolean;
  revoked: boolean;
  backgrounded: boolean;
  relayReady: boolean;
  context: P2pRelayContext | null;
  policy: ValidatedP2pAttemptPolicy | null;
  policyBlockReason: P2pStayOnRelayReason;
  policyBlockCode: P2pDiagnosticCode;
  killBlockedUntilAbove: number;
  now: number;
  consecutiveFailures: number;
  maxConsecutiveFailures: number;
  backoffUntil: number | null;
  qualityCooldownActive: boolean;
  hasRuntimeHooks: boolean;
}>): Readonly<{ reason: P2pStayOnRelayReason; code: P2pDiagnosticCode; expirePolicy?: boolean }> | null {
  const { context: ctx, policy } = input;
  if (input.cleanupPoisoned) return { reason: 'cleanup_blocked', code: 'cleanup_failed' };
  if (input.revoked || ctx?.revoked === true) return { reason: 'auth_invalidated', code: 'revoked' };
  if (input.backgrounded) return { reason: 'app_backgrounded', code: 'app_backgrounded' };
  if (ctx === null || !input.relayReady || ctx.relayHealthy === false) {
    return { reason: 'direct_not_attempted', code: 'relay_not_ready' };
  }
  if (ctx.routeKind === 'ssh') return { reason: 'strict_route_preference', code: 'ssh_route_active' };
  if (ctx.strictRoutePreference === 'ssh-only' || ctx.strictRoutePreference === 'relay-only') {
    return { reason: 'strict_route_preference', code: 'strict_route_preference' };
  }
  if (ctx.failureCooldownActive === true) return { reason: 'backoff_cooling', code: 'failure_cooldown' };
  if (policy === null) return { reason: input.policyBlockReason, code: input.policyBlockCode };
  if (policy.killGeneration <= input.killBlockedUntilAbove) {
    return { reason: 'kill_switched', code: 'kill_switched' };
  }
  if (input.now >= policy.expiresAt || (policy.issuedAt !== undefined && input.now < policy.issuedAt)) {
    return { reason: 'policy_unavailable', code: 'policy_expired', expirePolicy: true };
  }
  if (
    policy.allowedPlatforms !== undefined &&
    (ctx.platform === undefined || !policy.allowedPlatforms.includes(ctx.platform))
  ) {
    return { reason: 'platform_unsupported', code: 'platform_unsupported' };
  }
  if (
    policy.minProtocolVersion !== undefined &&
    (ctx.protocolVersion === undefined || ctx.protocolVersion < policy.minProtocolVersion)
  ) {
    return { reason: 'policy_unavailable', code: 'protocol_incompatible' };
  }
  if (input.consecutiveFailures >= input.maxConsecutiveFailures) {
    return { reason: 'attempt_limit_reached', code: 'attempt_limit_reached' };
  }
  if (input.backoffUntil !== null && input.now < input.backoffUntil) {
    return { reason: 'backoff_cooling', code: 'backoff_scheduled' };
  }
  if (input.qualityCooldownActive) return { reason: 'backoff_cooling', code: 'quality_cooldown' };
  if (!input.hasRuntimeHooks) return { reason: 'platform_unsupported', code: 'native_module_missing' };
  return null;
}

export function extractTicketSessionId(ticket: unknown, fallback?: string): string | null {
  if (
    typeof ticket === 'object' &&
    ticket !== null &&
    typeof (ticket as { p2pSessionId?: unknown }).p2pSessionId === 'string'
  ) {
    return (ticket as { p2pSessionId: string }).p2pSessionId;
  }
  return typeof fallback === 'string' ? fallback : null;
}

export type P2pPolicyRevisionKey = Readonly<{ killGeneration: number; policyRevision: number }>;

function readDisableScope(raw: P2pAttemptPolicyInput): 'policy' | 'local_scope' | null {
  try {
    const scope = raw.disableScope;
    if (scope === undefined || scope === 'policy') return 'policy';
    if (scope === 'local_scope') return 'local_scope';
    return null;
  } catch {
    return null;
  }
}

export type PolicyUpdateDecision =
  | Readonly<{ kind: 'ignore_stale'; code: 'kill_generation_stale' | 'policy_invalid' }>
  | Readonly<{
      kind: 'clear';
      reason: P2pStayOnRelayReason;
      code: P2pDiagnosticCode;
      nextHighestKill?: number;
      nextLastAcceptedPolicyRevision?: number;
      nextDisabledAtRevision?: P2pPolicyRevisionKey | null;
    }>
  | Readonly<{
      kind: 'accept';
      policy: ValidatedP2pAttemptPolicy;
      nextHighestKill: number;
      resetRetryBudget: boolean;
      abortExisting: boolean;
    }>;

export function decidePolicyUpdate(input: Readonly<{
  raw: P2pAttemptPolicyInput | null;
  parsed:
    | Readonly<{ ok: true; policy: ValidatedP2pAttemptPolicy }>
    | Readonly<{
        ok: false;
        reason: P2pStayOnRelayReason;
        code: P2pDiagnosticCode;
        envelopeValid?: boolean;
        policyRevision?: number;
        killGeneration?: number;
      }>;
  highestKillGeneration: number;
  killBlockedUntilAbove: number;
  lastAcceptedPolicyRevision: number | null;
  currentPolicyRevision: number | null;
  disabledAtRevision: P2pPolicyRevisionKey | null;
}>): PolicyUpdateDecision {
  if (input.raw === null) return { kind: 'clear', reason: 'policy_unavailable', code: 'policy_missing' };
  if (!input.parsed.ok) {
    if (
      input.parsed.code === 'policy_disabled' &&
      input.parsed.envelopeValid === true &&
      input.parsed.killGeneration !== undefined
    ) {
      if (input.parsed.killGeneration < input.highestKillGeneration) {
        return { kind: 'ignore_stale', code: 'kill_generation_stale' };
      }
      const killed = input.parsed.killGeneration <= input.killBlockedUntilAbove;
      const disableScope = readDisableScope(input.raw);
      if (disableScope === null) {
        return { kind: 'clear', reason: killed ? 'kill_switched' : 'policy_unavailable', code: killed ? 'kill_switched' : 'policy_invalid' };
      }
      if (
        input.parsed.killGeneration === input.highestKillGeneration &&
        input.parsed.policyRevision !== undefined &&
        input.lastAcceptedPolicyRevision !== null &&
        input.parsed.policyRevision < input.lastAcceptedPolicyRevision
      ) {
        return { kind: 'ignore_stale', code: 'policy_invalid' };
      }
      const killAdvanced = input.parsed.killGeneration > input.highestKillGeneration;
      const nextHighestKill = Math.max(input.highestKillGeneration, input.parsed.killGeneration);
      const nextLastAcceptedPolicyRevision =
        input.parsed.policyRevision === undefined
          ? undefined
          : killAdvanced
            ? input.parsed.policyRevision
            : Math.max(input.lastAcceptedPolicyRevision ?? -1, input.parsed.policyRevision);
      const sameLockedRev =
        !killAdvanced &&
        input.parsed.policyRevision !== undefined &&
        input.disabledAtRevision !== null &&
        input.disabledAtRevision.killGeneration === input.parsed.killGeneration &&
        input.disabledAtRevision.policyRevision === input.parsed.policyRevision;
      const nextDisabledAtRevision: P2pPolicyRevisionKey | null =
        disableScope === 'policy'
          ? input.parsed.policyRevision !== undefined
            ? Object.freeze({ killGeneration: input.parsed.killGeneration, policyRevision: input.parsed.policyRevision })
            : killAdvanced ? null : input.disabledAtRevision
          : !killAdvanced && input.parsed.policyRevision === undefined
            ? input.disabledAtRevision
            : sameLockedRev ? input.disabledAtRevision : null;
      return {
        kind: 'clear',
        reason: killed ? 'kill_switched' : 'policy_disabled',
        code: killed ? 'kill_switched' : 'policy_disabled',
        nextHighestKill,
        nextDisabledAtRevision,
        ...(nextLastAcceptedPolicyRevision === undefined ? {} : { nextLastAcceptedPolicyRevision }),
      };
    }
    const killed = input.parsed.killGeneration !== undefined && input.parsed.killGeneration <= input.killBlockedUntilAbove;
    return { kind: 'clear', reason: killed ? 'kill_switched' : input.parsed.reason, code: killed ? 'kill_switched' : input.parsed.code };
  }
  const next = input.parsed.policy;
  if (next.killGeneration <= input.killBlockedUntilAbove) {
    return { kind: 'clear', reason: 'kill_switched', code: 'kill_switched' };
  }
  if (
    input.lastAcceptedPolicyRevision !== null &&
    next.killGeneration === input.highestKillGeneration &&
    next.policyRevision < input.lastAcceptedPolicyRevision
  ) {
    return { kind: 'ignore_stale', code: 'policy_invalid' };
  }
  if (
    input.disabledAtRevision !== null &&
    next.killGeneration === input.disabledAtRevision.killGeneration &&
    next.policyRevision === input.disabledAtRevision.policyRevision
  ) {
    return { kind: 'ignore_stale', code: 'policy_invalid' };
  }
  const killAdvanced = next.killGeneration > input.highestKillGeneration;
  return {
    kind: 'accept',
    policy: next,
    nextHighestKill: Math.max(input.highestKillGeneration, next.killGeneration),
    resetRetryBudget:
      input.lastAcceptedPolicyRevision === null ||
      killAdvanced ||
      next.policyRevision > input.lastAcceptedPolicyRevision,
    abortExisting:
      (input.currentPolicyRevision !== null && input.currentPolicyRevision !== next.policyRevision) ||
      killAdvanced,
  };
}
