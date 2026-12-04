import type { ProviderId } from "../contracts.js";
import {
  getHost,
  getHostRuntimeCapabilityEvidence,
  revokeHostRuntimeCapabilityEvidence,
  saveHostRuntimeCapabilityEvidence,
  type HostRow,
} from "../db.js";
import {
  assertUsableProviderRuntimeCapabilities,
  DelegationRuntimeError,
  PROVIDER_RUNTIME_CAPABILITY_EVIDENCE_MAX_AGE_MS,
  type ProviderRuntimeCapabilityEvidenceV1,
} from "../delegationRuntime.js";
import {
  buildFailClosedProviderRuntimeCapabilityEvidence,
  buildProviderRuntimeCapabilityEvidence,
  providerRuntimeTransportForHost,
  type ProviderRuntimeCapabilityObservationV1,
} from "../providerRuntimeCapabilityEvidence.js";

export type HostCapabilityEvidence = ProviderRuntimeCapabilityEvidenceV1;

export interface HostCapabilityPublishInput {
  userId: string;
  host: Pick<HostRow, "id" | "config" | "updatedAt">;
  connectionEpoch: string;
  observation: ProviderRuntimeCapabilityObservationV1 | unknown;
  now?: number;
}

export interface HostCapabilityReadOptions {
  now?: number;
  ttlMs?: number;
  expectedConfigVersion?: number;
  expectedConnectionEpoch?: string;
}

export type HostCapabilityCheckResult =
  | { ok: true; evidence: HostCapabilityEvidence }
  | {
      ok: false;
      code: "provider_adapter_unverified" | "provider_adapter_unsupported";
      reason: string;
    };

interface HostCapabilityEpochState {
  activeEpoch: string | null;
  revokedEpochs: Set<string>;
  publishedEpochs: Map<ProviderId, string>;
  lastRevokedAt: number;
  lastPublishedObservedAt: number;
}

const MAX_RETAINED_REVOKED_EPOCHS = 64;
const MAX_CLOCK_SKEW_MS = 60_000;

const epochStates = new Map<string, HostCapabilityEpochState>();

function stateKey(userId: string, hostId: string): string {
  return `${userId}\0${hostId}`;
}

function validEpochId(value: unknown): value is string {
  return (
    typeof value === "string"
    && value.length > 0
    && value.length <= 128
    && !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function validTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function rememberRevokedEpoch(state: HostCapabilityEpochState, epoch: string): void {
  if (state.revokedEpochs.has(epoch)) return;
  if (state.revokedEpochs.size >= MAX_RETAINED_REVOKED_EPOCHS) {
    const oldest = state.revokedEpochs.values().next().value;
    if (oldest !== undefined) state.revokedEpochs.delete(oldest);
  }
  state.revokedEpochs.add(epoch);
}

function getOrCreateEpochState(userId: string, hostId: string): HostCapabilityEpochState {
  const key = stateKey(userId, hostId);
  let state = epochStates.get(key);
  if (!state) {
    state = {
      activeEpoch: null,
      revokedEpochs: new Set<string>(),
      publishedEpochs: new Map<ProviderId, string>(),
      lastRevokedAt: 0,
      lastPublishedObservedAt: 0,
    };
    epochStates.set(key, state);
  }
  return state;
}

/**
 * Compute a strictly monotonic observation timestamp for a live connection on
 * this Host so rapid reconnects or sequential RPC observations within the same
 * millisecond do not collide with the prior revocation or observation fence.
 */
export function nextHostCapabilityTimestamp(
  userId: string,
  hostId: string,
  now = Date.now(),
): number {
  const base = validTimestamp(now) ? now : Date.now();
  const state = epochStates.get(stateKey(userId, hostId));
  if (!state) return base;
  const floor = Math.max(state.lastRevokedAt, state.lastPublishedObservedAt);
  if (floor >= base && floor - base < MAX_CLOCK_SKEW_MS - 1) {
    return floor + 1;
  }
  return base;
}

/** Returns true if this Host has already observed an epoch revocation in this process. */
export function hasHostCapabilityRevocation(userId: string, hostId: string): boolean {
  const state = epochStates.get(stateKey(userId, hostId));
  return Boolean(state && (state.lastRevokedAt > 0 || state.revokedEpochs.size > 0));
}

/** Register/refresh the active connection epoch when HostConnection.open() binds a transport. */
export function registerHostCapabilityEpoch(
  userId: string,
  hostId: string,
  connectionEpoch: string,
): void {
  if (!userId || !hostId || !validEpochId(connectionEpoch)) return;
  const state = getOrCreateEpochState(userId, hostId);
  if (state.revokedEpochs.has(connectionEpoch)) return;
  if (state.activeEpoch && state.activeEpoch !== connectionEpoch) {
    rememberRevokedEpoch(state, state.activeEpoch);
    state.publishedEpochs.clear();
  }
  state.activeEpoch = connectionEpoch;
}

function saveFailClosedOverwrite(
  userId: string,
  host: Pick<HostRow, "id" | "config" | "updatedAt">,
  now: number,
  state: HostCapabilityEpochState,
): HostCapabilityEvidence | null {
  const attemptAt = Math.max(
    now,
    state.lastRevokedAt >= now ? state.lastRevokedAt + 1 : now,
    state.lastPublishedObservedAt >= now ? state.lastPublishedObservedAt + 1 : now,
  );
  if (attemptAt > now + MAX_CLOCK_SKEW_MS) {
    revokeHostRuntimeCapabilityEvidence(userId, host.id, now);
    state.lastRevokedAt = Math.max(state.lastRevokedAt, now);
    state.publishedEpochs.clear();
    return null;
  }
  const failClosed = buildFailClosedProviderRuntimeCapabilityEvidence(
    host,
    attemptAt,
    "host-report",
  );
  try {
    saveHostRuntimeCapabilityEvidence(userId, failClosed, now);
    state.lastPublishedObservedAt = Math.max(state.lastPublishedObservedAt, failClosed.observedAt);
    state.publishedEpochs.set(failClosed.providerId, state.activeEpoch!);
    return failClosed;
  } catch {
    // If SQLite rejects the overwrite (e.g. concurrent revocation or config update),
    // actively revoke cached capability claims so an older supported row cannot survive.
    revokeHostRuntimeCapabilityEvidence(userId, host.id, now);
    state.lastRevokedAt = Math.max(state.lastRevokedAt, now);
    state.publishedEpochs.clear();
    return null;
  }
}

/**
 * Accept only live host-report observations bound to the active connectionEpoch
 * and current persisted host.updatedAt. Late/revoked/stale-config reports return
 * null without overwriting. Malformed or unverified observations downgrade to
 * explicit fail-closed all-unknown evidence to overwrite any prior supported row.
 */
export async function publishHostCapabilityInventory(
  input: HostCapabilityPublishInput,
): Promise<HostCapabilityEvidence | null> {
  const now = input.now ?? Date.now();
  if (!validTimestamp(now)) return null;
  if (!input.userId || !input.host?.id || !validEpochId(input.connectionEpoch)) return null;

  const state = epochStates.get(stateKey(input.userId, input.host.id));
  if (
    !state
    || state.activeEpoch !== input.connectionEpoch
    || state.revokedEpochs.has(input.connectionEpoch)
  ) {
    return null;
  }

  const persistedHost = getHost(input.userId, input.host.id);
  if (!persistedHost || persistedHost.updatedAt !== input.host.updatedAt) {
    return null;
  }

  const evidence = buildProviderRuntimeCapabilityEvidence(
    persistedHost,
    input.observation,
    now,
    "host-report",
  );
  if (!evidence) {
    return saveFailClosedOverwrite(input.userId, persistedHost, now, state);
  }

  // Re-verify active epoch right before persisting.
  if (state.activeEpoch !== input.connectionEpoch || state.revokedEpochs.has(input.connectionEpoch)) {
    return null;
  }

  try {
    saveHostRuntimeCapabilityEvidence(input.userId, evidence, now);
    state.lastPublishedObservedAt = Math.max(state.lastPublishedObservedAt, evidence.observedAt);
    state.publishedEpochs.set(evidence.providerId, input.connectionEpoch);
    return evidence;
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const allUnknown = Object.values(evidence.capabilities).every((cap) => cap === "unknown");
    if (
      allUnknown
      && /same observation time|older runtime capability evidence/i.test(message)
      && state.activeEpoch === input.connectionEpoch
      && !state.revokedEpochs.has(input.connectionEpoch)
    ) {
      return saveFailClosedOverwrite(input.userId, persistedHost, now, state);
    }
    return null;
  }
}

/**
 * Disconnect / closeAsync / config-replacement fence: immediately invalidate the
 * in-memory epoch and write the monotonic SQLite revocation timestamp.
 */
export function revokeHostCapabilityEpoch(
  userId: string,
  hostId: string,
  connectionEpoch: string | null,
  now = Date.now(),
): void {
  if (!userId || !hostId) return;
  const effectiveNow = validTimestamp(now) ? now : Date.now();
  const state = getOrCreateEpochState(userId, hostId);

  if (connectionEpoch === null) {
    if (state.activeEpoch !== null) rememberRevokedEpoch(state, state.activeEpoch);
    state.activeEpoch = null;
    state.publishedEpochs.clear();
    state.lastRevokedAt = Math.max(state.lastRevokedAt, effectiveNow);
    revokeHostRuntimeCapabilityEvidence(userId, hostId, effectiveNow);
    return;
  }

  if (validEpochId(connectionEpoch)) {
    rememberRevokedEpoch(state, connectionEpoch);
  }

  // If a newer replacement epoch is already active, do not clobber it with a
  // delayed close callback from the superseded connection.
  if (state.activeEpoch !== null && state.activeEpoch !== connectionEpoch) {
    return;
  }

  state.activeEpoch = null;
  state.publishedEpochs.clear();
  state.lastRevokedAt = Math.max(state.lastRevokedAt, effectiveNow);
  revokeHostRuntimeCapabilityEvidence(userId, hostId, effectiveNow);
}

/**
 * Read valid production capability evidence (compatible drop-in replacement for
 * getHostRuntimeCapabilityEvidence). Missing, test-fixture, agent hosts,
 * configVersion drift, epoch mismatch, disconnect revocation, TTL expiry or
 * >60s future clock skew all return null.
 */
export function getValidHostCapabilityEvidence(
  userId: string,
  hostId: string,
  providerId: ProviderId,
  options: HostCapabilityReadOptions = {},
): HostCapabilityEvidence | null {
  const now = options.now ?? Date.now();
  if (!validTimestamp(now)) return null;

  let effectiveTtlMs = PROVIDER_RUNTIME_CAPABILITY_EVIDENCE_MAX_AGE_MS;
  if (options.ttlMs !== undefined) {
    if (typeof options.ttlMs !== "number" || !Number.isFinite(options.ttlMs) || options.ttlMs < 0) {
      return null;
    }
    effectiveTtlMs = Math.min(options.ttlMs, PROVIDER_RUNTIME_CAPABILITY_EVIDENCE_MAX_AGE_MS);
  }

  const host = getHost(userId, hostId);
  if (!host || host.config.kind === "agent") return null;

  if (
    options.expectedConfigVersion !== undefined
    && host.updatedAt !== options.expectedConfigVersion
  ) {
    return null;
  }

  const state = epochStates.get(stateKey(userId, hostId));
  if (options.expectedConnectionEpoch !== undefined) {
    if (
      !validEpochId(options.expectedConnectionEpoch)
      || !state
      || state.activeEpoch !== options.expectedConnectionEpoch
      || state.revokedEpochs.has(options.expectedConnectionEpoch)
      || state.publishedEpochs.get(providerId) !== options.expectedConnectionEpoch
    ) {
      return null;
    }
  } else if (state) {
    if (
      state.activeEpoch === null
      || state.publishedEpochs.get(providerId) !== state.activeEpoch
    ) {
      return null;
    }
  }

  const evidence = getHostRuntimeCapabilityEvidence(userId, hostId, providerId, now);
  if (!evidence) return null;

  if (
    evidence.source !== "host-report"
    || evidence.hostUpdatedAt !== host.updatedAt
    || evidence.transport !== providerRuntimeTransportForHost(host)
    || evidence.observedAt > now + MAX_CLOCK_SKEW_MS
    || now - evidence.observedAt > effectiveTtlMs
  ) {
    return null;
  }

  return evidence;
}

/**
 * Strictly validate production capability evidence and return deterministic
 * fail-closed error codes (requires start/events/cancel/collect all supported,
 * allowTestFixture=false).
 */
export function checkHostCapabilityEvidence(
  userId: string,
  hostId: string,
  providerId: ProviderId,
  options?: HostCapabilityReadOptions,
): HostCapabilityCheckResult {
  const now = options?.now ?? Date.now();
  const evidence = getValidHostCapabilityEvidence(userId, hostId, providerId, options);
  if (!evidence) {
    return {
      ok: false,
      code: "provider_adapter_unverified",
      reason: "versioned Provider runtime capability evidence is missing, stale, revoked, or unverified",
    };
  }
  try {
    const usable = assertUsableProviderRuntimeCapabilities(
      evidence,
      { providerId, hostId, now },
      { allowTestFixture: false },
    );
    return { ok: true, evidence: usable };
  } catch (error) {
    if (error instanceof DelegationRuntimeError) {
      return {
        ok: false,
        code:
          error.code === "provider_adapter_unsupported"
            ? "provider_adapter_unsupported"
            : "provider_adapter_unverified",
        reason: error.message,
      };
    }
    return {
      ok: false,
      code: "provider_adapter_unverified",
      reason: "versioned Provider runtime capability evidence failed verification",
    };
  }
}
