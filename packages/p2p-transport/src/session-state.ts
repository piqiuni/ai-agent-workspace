import {
  AUTH_STATES,
  CANDIDATE_STATES,
  EFFECTIVE_PATHS,
  ICE_STATES,
  MAX_LEASE_MS,
  P2P_WIRE_VERSION,
  QUALITY_STATES,
  SWITCH_STATES,
  type CandidateState,
  type EffectivePath,
  type QualityState,
  type SwitchState,
} from "./constants.js";
import {
  assertAllowedKeys,
  assertNoSensitiveFields,
  assertRecord,
  childPath,
  deepFreeze,
  fail,
  readBoolean,
  readEnum,
  readExtensions,
  readHexDigest,
  readInteger,
  readOptionalHexDigest,
  readUuidV4,
  readVersion,
} from "./validation-core.js";
import type {
  CandidateTicket,
  LeaseReport,
  P2pBindingMaterial,
  P2pSessionSnapshot,
  P2pStageFlags,
} from "./types.js";

export function parseLeaseReport(input: unknown, path = "$"): LeaseReport {
  assertNoSensitiveFields(input, [], path);
  const record = assertRecord(input, path);
  assertAllowedKeys(
    record,
    [
      "v",
      "p2pSessionId",
      "routeGeneration",
      "grantRevision",
      "p2pPolicyRevision",
      "killGeneration",
      "p2pBindingDigest",
      "sessionStartedAt",
      "issuedAt",
      "expiresAt",
      "absoluteExpiresAt",
    ],
    ["extensions"],
    path,
  );
  readVersion(record, "v", path);
  const p2pSessionId = readUuidV4(record, "p2pSessionId", path);
  const routeGeneration = readInteger(record, "routeGeneration", 1, Number.MAX_SAFE_INTEGER, path);
  const grantRevision = readInteger(record, "grantRevision", 0, Number.MAX_SAFE_INTEGER, path);
  const p2pPolicyRevision = readInteger(
    record,
    "p2pPolicyRevision",
    0,
    Number.MAX_SAFE_INTEGER,
    path,
  );
  const killGeneration = readInteger(record, "killGeneration", 0, Number.MAX_SAFE_INTEGER, path);
  const p2pBindingDigest = readHexDigest(record, "p2pBindingDigest", path);
  const sessionStartedAt = readInteger(record, "sessionStartedAt", 0, Number.MAX_SAFE_INTEGER, path);
  const issuedAt = readInteger(record, "issuedAt", 0, Number.MAX_SAFE_INTEGER, path);
  const expiresAt = readInteger(record, "expiresAt", 1, Number.MAX_SAFE_INTEGER, path);
  const absoluteExpiresAt = readInteger(
    record,
    "absoluteExpiresAt",
    1,
    Number.MAX_SAFE_INTEGER,
    path,
  );
  if (sessionStartedAt > issuedAt || expiresAt <= issuedAt || expiresAt > absoluteExpiresAt) {
    fail("protocol_invariant", "Lease timestamps are inconsistent", path);
  }
  if (expiresAt - issuedAt > 60_000) {
    fail(
      "out_of_range",
      "Lease duration exceeds the 60-second default maximum",
      childPath(path, "expiresAt"),
    );
  }
  if (absoluteExpiresAt - sessionStartedAt > MAX_LEASE_MS) {
    fail("out_of_range", "Absolute lease cap exceeds 8 hours", childPath(path, "absoluteExpiresAt"));
  }
  const extensions = readExtensions(record, path);
  return deepFreeze({
    v: P2P_WIRE_VERSION,
    p2pSessionId,
    routeGeneration,
    grantRevision,
    p2pPolicyRevision,
    killGeneration,
    p2pBindingDigest,
    sessionStartedAt,
    issuedAt,
    expiresAt,
    absoluteExpiresAt,
    ...(extensions === undefined ? {} : { extensions }),
  });
}

export function verifyLeaseReport(
  lease: LeaseReport,
  ticket: CandidateTicket,
  material: P2pBindingMaterial,
  nowMs: number,
): void {
  if (
    lease.p2pSessionId !== ticket.p2pSessionId ||
    lease.routeGeneration !== ticket.routeGeneration ||
    lease.grantRevision !== ticket.grantRevision ||
    lease.p2pPolicyRevision !== ticket.p2pPolicyRevision ||
    lease.killGeneration !== ticket.killGeneration ||
    lease.p2pBindingDigest !== material.p2pBindingDigest ||
    lease.sessionStartedAt < ticket.issuedAt
  ) {
    fail("digest_mismatch", "Lease does not match the active P2P binding", "$");
  }
  if (nowMs < lease.issuedAt) fail("future_dated", "Lease is not active yet", "$.issuedAt");
  if (nowMs >= lease.expiresAt) fail("expired", "P2P lease expired", "$.expiresAt");
}

function parseStageEvidence(input: unknown, path: string) {
  assertNoSensitiveFields(input, [], path);
  const record = assertRecord(input, path);
  const keys = [
    "finalBindingVerified",
    "qualityPolicyAccepted",
    "routeGenerationCurrent",
    "leaseValid",
    "policyCurrent",
    "relayHealthy",
    "noInFlightWrites",
    "noOutcomeUnknownWrites",
    "newConnectionEpochPrepared",
  ] as const;
  assertAllowedKeys(record, keys, [], path);
  return deepFreeze({
    finalBindingVerified: readBoolean(record, keys[0], undefined, path),
    qualityPolicyAccepted: readBoolean(record, keys[1], undefined, path),
    routeGenerationCurrent: readBoolean(record, keys[2], undefined, path),
    leaseValid: readBoolean(record, keys[3], undefined, path),
    policyCurrent: readBoolean(record, keys[4], undefined, path),
    relayHealthy: readBoolean(record, keys[5], undefined, path),
    noInFlightWrites: readBoolean(record, keys[6], undefined, path),
    noOutcomeUnknownWrites: readBoolean(record, keys[7], undefined, path),
    newConnectionEpochPrepared: readBoolean(record, keys[8], undefined, path),
  });
}

export function parseP2pSessionSnapshot(input: unknown, path = "$"): P2pSessionSnapshot {
  assertNoSensitiveFields(input, [], path);
  const record = assertRecord(input, path);
  assertAllowedKeys(
    record,
    [
      "v",
      "p2pSessionId",
      "routeGeneration",
      "sessionScopeDigest",
      "candidateState",
      "iceState",
      "authState",
      "qualityState",
      "switchState",
      "effectivePath",
      "evidence",
      "updatedAt",
    ],
    ["signalingBindingDigest", "p2pBindingDigest", "extensions"],
    path,
  );
  readVersion(record, "v", path);
  const p2pSessionId = readUuidV4(record, "p2pSessionId", path);
  const routeGeneration = readInteger(record, "routeGeneration", 1, Number.MAX_SAFE_INTEGER, path);
  const sessionScopeDigest = readHexDigest(record, "sessionScopeDigest", path);
  const signalingBindingDigest = readOptionalHexDigest(record, "signalingBindingDigest", path);
  const p2pBindingDigest = readOptionalHexDigest(record, "p2pBindingDigest", path);
  const candidateState: CandidateState = readEnum(record, "candidateState", CANDIDATE_STATES, path);
  const iceState = readEnum(record, "iceState", ICE_STATES, path);
  const authState = readEnum(record, "authState", AUTH_STATES, path);
  const qualityState: QualityState = readEnum(record, "qualityState", QUALITY_STATES, path);
  const switchState: SwitchState = readEnum(record, "switchState", SWITCH_STATES, path);
  const effectivePath: EffectivePath = readEnum(record, "effectivePath", EFFECTIVE_PATHS, path);
  const evidence = parseStageEvidence(record.evidence, childPath(path, "evidence"));
  const updatedAt = readInteger(record, "updatedAt", 0, Number.MAX_SAFE_INTEGER, path);

  const hasP2pAttempt =
    candidateState !== "not_requested" ||
    iceState !== "not_started" ||
    authState !== "not_started" ||
    qualityState !== "not_started" ||
    switchState !== "blocked" ||
    signalingBindingDigest !== undefined ||
    p2pBindingDigest !== undefined;
  if (effectivePath === "none" && hasP2pAttempt) {
    fail(
      "protocol_invariant",
      "P2P attempts require an active Relay effectivePath",
      "$.effectivePath",
    );
  }
  if (effectivePath === "none" && evidence.relayHealthy) {
    fail(
      "protocol_invariant",
      "relayHealthy requires an active Relay effectivePath",
      "$.evidence.relayHealthy",
    );
  }
  if (
    (switchState === "preparing" ||
      switchState === "barrier" ||
      switchState === "committing" ||
      switchState === "rolled_back" ||
      switchState === "fallback_only") &&
    effectivePath !== "relay"
  ) {
    fail(
      "protocol_invariant",
      "P2P switch preparation and rollback require effectivePath=relay",
      "$.effectivePath",
    );
  }
  if (iceState !== "not_started" && candidateState !== "complete") {
    fail("protocol_invariant", "ICE cannot advance before candidate gathering completes", path);
  }
  if (
    (authState === "handshaking" ||
      authState === "authenticated" ||
      authState === "failed") &&
    iceState !== "connected"
  ) {
    fail("protocol_invariant", "P2P authentication requires a connected ICE path", path);
  }
  if (
    (qualityState === "sampling" ||
      qualityState === "passed" ||
      qualityState === "degraded" ||
      qualityState === "stale" ||
      qualityState === "failed") &&
    authState !== "authenticated"
  ) {
    fail("protocol_invariant", "Quality sampling requires completed P2P authentication", path);
  }
  if (
    (switchState === "preparing" ||
      switchState === "barrier" ||
      switchState === "committing" ||
      switchState === "committed") &&
    qualityState !== "passed"
  ) {
    fail("protocol_invariant", "Switch preparation requires accepted quality", path);
  }
  if (
    (switchState === "rolled_back" || switchState === "fallback_only") &&
    effectivePath !== "relay"
  ) {
    fail("protocol_invariant", "Rollback/fallback states require the Relay effective path", path);
  }
  if ((effectivePath === "direct") !== (switchState === "committed")) {
    fail(
      "protocol_invariant",
      "direct effectivePath and committed switchState must coincide",
      path,
    );
  }
  if (authState === "authenticated" && p2pBindingDigest === undefined) {
    fail("missing_field", "Authenticated sessions require p2pBindingDigest", "$.p2pBindingDigest");
  }
  const extensions = readExtensions(record, path);
  return deepFreeze({
    v: P2P_WIRE_VERSION,
    p2pSessionId,
    routeGeneration,
    sessionScopeDigest,
    ...(signalingBindingDigest === undefined ? {} : { signalingBindingDigest }),
    ...(p2pBindingDigest === undefined ? {} : { p2pBindingDigest }),
    candidateState,
    iceState,
    authState,
    qualityState,
    switchState,
    effectivePath,
    evidence,
    updatedAt,
    ...(extensions === undefined ? {} : { extensions }),
  });
}

export function deriveP2pStages(snapshot: P2pSessionSnapshot): P2pStageFlags {
  const pathCanHostAttempt =
    snapshot.effectivePath === "relay" ||
    (snapshot.effectivePath === "direct" && snapshot.switchState === "committed");
  const candidateAvailable = pathCanHostAttempt && snapshot.candidateState === "complete";
  const iceConnected = candidateAvailable && snapshot.iceState === "connected";
  const authenticated =
    iceConnected &&
    snapshot.authState === "authenticated" &&
    snapshot.evidence.finalBindingVerified &&
    snapshot.p2pBindingDigest !== undefined;
  const qualityAccepted =
    authenticated &&
    snapshot.qualityState === "passed" &&
    snapshot.evidence.qualityPolicyAccepted;
  const switchEvidenceReady =
    qualityAccepted &&
    snapshot.effectivePath === "relay" &&
    snapshot.evidence.relayHealthy &&
    snapshot.evidence.routeGenerationCurrent &&
    snapshot.evidence.leaseValid &&
    snapshot.evidence.policyCurrent &&
    snapshot.evidence.noInFlightWrites &&
    snapshot.evidence.noOutcomeUnknownWrites &&
    snapshot.evidence.newConnectionEpochPrepared;
  const switchAllowed =
    switchEvidenceReady &&
    (snapshot.switchState === "blocked" ||
      snapshot.switchState === "preparing" ||
      snapshot.switchState === "barrier" ||
      snapshot.switchState === "committing");
  const directEffective =
    snapshot.switchState === "committed" && snapshot.effectivePath === "direct";
  return deepFreeze({
    candidateAvailable,
    iceConnected,
    authenticated,
    qualityAccepted,
    switchAllowed,
    directEffective,
  });
}

export function assertSwitchAllowed(snapshot: P2pSessionSnapshot): P2pStageFlags {
  const stages = deriveP2pStages(snapshot);
  if (!stages.qualityAccepted) {
    fail("quality_not_accepted", "P2P switch requires authenticated, policy-accepted quality", "$");
  }
  if (!stages.switchAllowed) {
    fail("switch_blocked", "P2P switch preconditions are not satisfied", "$");
  }
  return stages;
}
