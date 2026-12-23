import type { DatabaseSync } from "node:sqlite";

import {
  canonicalPublicBundleJson,
  parseDevicePublicBundle,
  type DevicePublicBundle,
} from "../../deviceTranscript.js";
import type { GatewayNoiseBinding, GatewayNoiseRoute } from "../gateway/noiseTransport.js";
import { mobileGrantSetDigest } from "../identity/capabilities.js";
import { canonicalJson } from "../identity/canonical.js";
import { mobilePairingBootstrapDigest } from "../identity/pairingProbe.js";
import type { MobileIdentityRepository } from "../identity/repository.js";
import type { MobileIdentityService } from "../identity/service.js";
import type {
  GatewayPublicBundle,
  MobileRoute,
} from "../identity/types.js";
import {
  gatewayKeyFingerprint,
  hashMobilePairingCode,
  mobilePairingCodeHashMatches,
  normalizeMobileRoutesResult,
  validateMobilePairingBootstrap,
} from "../identity/validation.js";
import type { MobileAuthContext } from "../protocol/types.js";
import {
  assertVerifiedSshDirectPolicy,
  sshRouteMatchesPolicy,
} from "./policy.js";
import { sshAuthorizedKeyRouteId } from "./authorizedKeys/helpers.js";
import {
  SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT,
  type SshDirectPolicy,
} from "./types.js";

const EMPTY_GRANT_SET_DIGEST = mobileGrantSetDigest([]);

export type SshGatewayNoiseRoute = Extract<GatewayNoiseRoute, { readonly kind: "ssh" }>;

export interface SshNoiseAuthorizationDependencies {
  readonly database: DatabaseSync;
  readonly gatewayId: string;
  readonly gatewayKeyEpoch: number;
  readonly gatewayPublicBundle: GatewayPublicBundle;
  readonly gatewayHttpPort: number;
  readonly mobileProtocolPort: number;
  readonly policy?: SshDirectPolicy;
  readonly identityService: Pick<MobileIdentityService, "authContextForDevice">;
  readonly identityRepository: Pick<
    MobileIdentityRepository,
    "findDeviceById" | "findIntentById" | "listActiveGrants"
  >;
  readonly now: () => number;
}

export interface SshNoiseAuthorization {
  readonly auth: MobileAuthContext;
  readonly expectedDeviceX25519PublicKey: Uint8Array;
  readonly capabilityDigest: string;
  readonly bootstrapDigest: string;
  readonly pending: boolean;
  readonly intentId: string;
  readonly route: SshGatewayNoiseRoute;
  readonly devicePublicBundle: DevicePublicBundle;
}

export function ensureSshDirectBindingSchema(database: DatabaseSync): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS mobile_ssh_pairing_bindings (
  device_id TEXT NOT NULL,
  intent_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  gateway_id TEXT NOT NULL,
  bootstrap_digest TEXT NOT NULL CHECK (length(bootstrap_digest) = 64),
  host_key_fingerprint TEXT NOT NULL,
  mobile_protocol_port INTEGER NOT NULL
    CHECK (mobile_protocol_port >= 1024 AND mobile_protocol_port <= 65535
      AND mobile_protocol_port <> 8060),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, intent_id, host_key_fingerprint, mobile_protocol_port)
);
CREATE INDEX IF NOT EXISTS idx_mobile_ssh_pairing_bindings_digest
  ON mobile_ssh_pairing_bindings(device_id, gateway_id, bootstrap_digest);
`);
}

export function authorizeSshNoiseConnection(
  dependencies: SshNoiseAuthorizationDependencies,
  input: {
    readonly binding: GatewayNoiseBinding;
    readonly devicePublicBundle: DevicePublicBundle;
  },
): SshNoiseAuthorization | null {
  const route = input.binding.route;
  if (
    route.kind !== "ssh" ||
    input.binding.gatewayId !== dependencies.gatewayId ||
    input.binding.gatewayKeyEpoch !== dependencies.gatewayKeyEpoch ||
    !validGatewayHttpPort(dependencies.gatewayHttpPort) ||
    !routeAllowedByPolicy(dependencies, route) ||
    !validRuntimeSshRoute(
      route,
      dependencies.gatewayHttpPort,
      dependencies.mobileProtocolPort,
    ) ||
    !sameDeviceBundleIdentity(input.devicePublicBundle, input.binding)
  ) {
    return null;
  }
  const devicePublicBundle = parseDevicePublicBundle(input.devicePublicBundle);
  if (!devicePublicBundle) return null;
  const expectedKey = decodeCanonicalPublicKey(devicePublicBundle.x25519PublicKey);
  if (!expectedKey) return null;

  const device = dependencies.identityRepository.findDeviceById(input.binding.deviceId);
  if (device) {
    const emptyGrants = bytesToHex(input.binding.capabilitySetDigest) === EMPTY_GRANT_SET_DIGEST;
    if (emptyGrants) {
      const pending = authorizePendingDevice(
        dependencies,
        input.binding,
        route,
        devicePublicBundle,
        expectedKey,
      );
      if (pending) return pending;
      return authorizeApprovedPairingStatus(
        dependencies,
        input.binding,
        route,
        devicePublicBundle,
        expectedKey,
        device,
      );
    }
    return authorizeApprovedDevice(dependencies, input.binding, route, devicePublicBundle, expectedKey, device);
  }
  return authorizePendingDevice(dependencies, input.binding, route, devicePublicBundle, expectedKey);
}

export function recordSshPairingBinding(
  dependencies: SshNoiseAuthorizationDependencies,
  input: {
    readonly bootstrap: unknown;
    readonly binding: GatewayNoiseBinding;
    readonly devicePublicBundle: DevicePublicBundle;
    readonly expectedUserId: string;
  },
): boolean {
  const route = input.binding.route;
  if (
    route.kind !== "ssh" ||
    !routeAllowedByPolicy(dependencies, route) ||
    !validRuntimeSshRoute(
      route,
      dependencies.gatewayHttpPort,
      dependencies.mobileProtocolPort,
    )
  ) {
    return false;
  }
  const bootstrap = validateMobilePairingBootstrap(
    input.bootstrap,
    undefined,
    dependencies.gatewayHttpPort,
  );
  if (
    !bootstrap ||
    bootstrap.gateway.id !== dependencies.gatewayId ||
    bootstrap.gateway.publicBundle.gatewayId !== dependencies.gatewayId ||
    bootstrap.gateway.publicBundle.keyEpoch !== dependencies.gatewayKeyEpoch ||
    canonicalJson(bootstrap.gateway.publicBundle) !==
      canonicalJson(dependencies.gatewayPublicBundle) ||
    bootstrap.gateway.keyFingerprint !==
      gatewayKeyFingerprint(dependencies.gatewayPublicBundle)
  ) {
    return false;
  }
  const intent = dependencies.identityRepository.findIntentById(bootstrap.intentId);
  if (
    !intent ||
    intent.userId !== input.expectedUserId ||
    intent.gatewayId !== dependencies.gatewayId ||
    intent.gatewayFingerprint !== bootstrap.gateway.keyFingerprint ||
    intent.expiresAt !== bootstrap.expiresAt ||
    canonicalJson(intent.gatewayPublicBundle) !==
      canonicalJson(bootstrap.gateway.publicBundle) ||
    canonicalJson(intent.routes) !== canonicalJson(bootstrap.routes) ||
    !mobilePairingCodeHashMatches(
      intent.codeHash,
      hashMobilePairingCode(bootstrap.pairingCode),
    ) ||
    !routeListContains(
      normalizeMobileRoutesResult(intent.routes, dependencies.gatewayHttpPort),
      route,
    ) ||
    input.devicePublicBundle.deviceId !== input.binding.deviceId ||
    input.devicePublicBundle.keyEpoch !== input.binding.deviceKeyEpoch
  ) {
    return false;
  }
  const digest = mobilePairingBootstrapDigest(bootstrap);
  if (digest !== bytesToHex(input.binding.bootstrapDigest)) return false;
  dependencies.database.prepare(
    `INSERT OR REPLACE INTO mobile_ssh_pairing_bindings
       (device_id, intent_id, user_id, gateway_id, bootstrap_digest,
        host_key_fingerprint, mobile_protocol_port, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.binding.deviceId,
    bootstrap.intentId,
    intent.userId,
    dependencies.gatewayId,
    digest,
    route.hostKeyFingerprint,
    route.mobileProtocolPort,
    dependencies.now(),
  );
  return true;
}

function authorizeApprovedDevice(
  dependencies: SshNoiseAuthorizationDependencies,
  binding: GatewayNoiseBinding,
  route: SshGatewayNoiseRoute,
  devicePublicBundle: DevicePublicBundle,
  expectedKey: Uint8Array,
  device: NonNullable<ReturnType<MobileIdentityRepository["findDeviceById"]>>,
): SshNoiseAuthorization | null {
  if (
    device.status !== "active" ||
    !sameDeviceBundle(device.publicBundle, devicePublicBundle)
  ) {
    return null;
  }
  const bootstrapDigest = bytesToHex(binding.bootstrapDigest);
  const intentId = approvedIntentIdForDevice(
    dependencies,
    device.id,
    device.userId,
    route,
    bootstrapDigest,
  );
  if (!intentId) return null;
  const intent = dependencies.identityRepository.findIntentById(intentId);
  if (
    !intent ||
    intent.userId !== device.userId ||
    intent.gatewayId !== dependencies.gatewayId ||
    !routeListContains(
      normalizeMobileRoutesResult(intent.routes, dependencies.gatewayHttpPort),
      route,
    )
  ) {
    return null;
  }
  const routeId = dependencies.policy
    ? sshAuthorizedKeyRouteId(route, dependencies.policy)
    : null;
  if (
    !routeId ||
    !hasActiveAuthorizedKeyLedger(dependencies.database, {
      gatewayId: dependencies.gatewayId,
      deviceId: device.id,
      userId: device.userId,
      intentId,
      routeId,
      bootstrapDigest,
    }) ||
    !hasStoredSshBinding(dependencies.database, {
      deviceId: device.id,
      userId: device.userId,
      gatewayId: dependencies.gatewayId,
      intentId,
      bootstrapDigest,
      route,
    }) &&
    !hasApprovedRelayBootstrapBinding(dependencies.database, {
      deviceId: device.id,
      userId: device.userId,
      gatewayId: dependencies.gatewayId,
      bootstrapDigest,
    })
  ) {
    return null;
  }
  const grants = dependencies.identityRepository.listActiveGrants(device.id, device.userId);
  const capabilityDigest = mobileGrantSetDigest(
    grants.map(({ capability, resource, constraints }) => ({
      capability,
      resource,
      constraints: constraints ?? {},
    })),
  );
  if (capabilityDigest !== bytesToHex(binding.capabilitySetDigest)) return null;
  const deviceAuth = dependencies.identityService.authContextForDevice(device.userId, device.id);
  if (!deviceAuth) return null;
  const auth = Object.freeze({
    ...deviceAuth,
    gatewayId: dependencies.gatewayId,
  });
  return {
    auth,
    expectedDeviceX25519PublicKey: expectedKey,
    capabilityDigest,
    bootstrapDigest,
    pending: false,
    intentId,
    route,
    devicePublicBundle,
  };
}

function authorizeApprovedPairingStatus(
  dependencies: SshNoiseAuthorizationDependencies,
  binding: GatewayNoiseBinding,
  route: SshGatewayNoiseRoute,
  devicePublicBundle: DevicePublicBundle,
  expectedKey: Uint8Array,
  device: NonNullable<ReturnType<MobileIdentityRepository["findDeviceById"]>>,
): SshNoiseAuthorization | null {
  if (
    device.status !== "active" ||
    !sameDeviceBundle(device.publicBundle, devicePublicBundle)
  ) {
    return null;
  }
  const bootstrapDigest = bytesToHex(binding.bootstrapDigest);
  const intentId = approvedIntentIdForDevice(
    dependencies,
    device.id,
    device.userId,
    route,
    bootstrapDigest,
  );
  if (!intentId) return null;
  const intent = dependencies.identityRepository.findIntentById(intentId);
  if (
    !intent ||
    intent.userId !== device.userId ||
    intent.gatewayId !== dependencies.gatewayId ||
    !routeListContains(
      normalizeMobileRoutesResult(intent.routes, dependencies.gatewayHttpPort),
      route,
    )
  ) {
    return null;
  }
  const routeId = dependencies.policy
    ? sshAuthorizedKeyRouteId(route, dependencies.policy)
    : null;
  if (
    !routeId ||
    !hasActiveAuthorizedKeyLedger(dependencies.database, {
      gatewayId: dependencies.gatewayId,
      deviceId: device.id,
      userId: device.userId,
      intentId,
      routeId,
      bootstrapDigest,
    }) ||
    !hasStoredSshBinding(dependencies.database, {
      deviceId: device.id,
      userId: device.userId,
      gatewayId: dependencies.gatewayId,
      intentId,
      bootstrapDigest,
      route,
    }) &&
    !hasApprovedRelayBootstrapBinding(dependencies.database, {
      deviceId: device.id,
      userId: device.userId,
      gatewayId: dependencies.gatewayId,
      bootstrapDigest,
    })
  ) {
    return null;
  }
  return {
    auth: Object.freeze({
      userId: device.userId,
      deviceId: device.id,
      gatewayId: dependencies.gatewayId,
      grantRevision: "0",
      grants: Object.freeze([]),
    }),
    expectedDeviceX25519PublicKey: expectedKey,
    capabilityDigest: EMPTY_GRANT_SET_DIGEST,
    bootstrapDigest,
    pending: true,
    intentId,
    route,
    devicePublicBundle,
  };
}

function authorizePendingDevice(
  dependencies: SshNoiseAuthorizationDependencies,
  binding: GatewayNoiseBinding,
  route: SshGatewayNoiseRoute,
  devicePublicBundle: DevicePublicBundle,
  expectedKey: Uint8Array,
): SshNoiseAuthorization | null {
  if (bytesToHex(binding.capabilitySetDigest) !== EMPTY_GRANT_SET_DIGEST) return null;
  const now = dependencies.now();
  const pendingRequest = pendingPairingRequestForDevice(
    dependencies.database,
    binding.deviceId,
  );
  if (
    pendingRequest &&
    (pendingRequest.intent_id === null ||
      pendingRequest.device_public_bundle_json !== canonicalPublicBundleJson(devicePublicBundle))
  ) {
    return null;
  }
  const intent =
    (pendingRequest?.intent_id
      ? dependencies.identityRepository.findIntentById(pendingRequest.intent_id)
      : null) ?? newestPendingIntentForRoute(dependencies, route, now);
  if (
    !intent ||
    intent.gatewayId !== dependencies.gatewayId ||
    intent.expiresAt <= now ||
    !["pending", "redeemed"].includes(intent.status) ||
    !routeListContains(
      normalizeMobileRoutesResult(intent.routes, dependencies.gatewayHttpPort),
      route,
    ) ||
    (pendingRequest && pendingRequest.intent_id !== intent.id)
  ) {
    return null;
  }
  return {
    auth: Object.freeze({
      userId: intent.userId,
      deviceId: binding.deviceId,
      gatewayId: dependencies.gatewayId,
      grantRevision: "0",
      grants: Object.freeze([]),
    }),
    expectedDeviceX25519PublicKey: expectedKey,
    capabilityDigest: EMPTY_GRANT_SET_DIGEST,
    bootstrapDigest: bytesToHex(binding.bootstrapDigest),
    pending: true,
    intentId: intent.id,
    route,
    devicePublicBundle,
  };
}

function pendingPairingRequestForDevice(
  database: DatabaseSync,
  deviceId: string,
): {
  readonly intent_id: string | null;
  readonly device_public_bundle_json: string | null;
} | null {
  const row = database.prepare(
    `SELECT intent_id, device_public_bundle_json
     FROM mobile_pairing_requests
     WHERE device_id = ? AND status = 'pending_owner_confirmation'
     ORDER BY submitted_at DESC LIMIT 1`,
  ).get(deviceId) as
    | { readonly intent_id?: string; readonly device_public_bundle_json?: string }
    | undefined;
  if (!row) return null;
  return {
    intent_id: typeof row.intent_id === "string" ? row.intent_id : null,
    device_public_bundle_json:
      typeof row.device_public_bundle_json === "string"
        ? row.device_public_bundle_json
        : null,
  };
}

function newestPendingIntentForRoute(
  dependencies: SshNoiseAuthorizationDependencies,
  route: SshGatewayNoiseRoute,
  now: number,
): ReturnType<MobileIdentityRepository["findIntentById"]> {
  const rows = dependencies.database.prepare(
    `SELECT id FROM mobile_pairing_intents
     WHERE gateway_id = ? AND status IN ('pending', 'redeemed') AND expires_at > ?
     ORDER BY issued_at DESC LIMIT 16`,
  ).all(dependencies.gatewayId, now) as Array<{ readonly id?: unknown }>;
  for (const row of rows) {
    if (typeof row.id !== "string") continue;
    const intent = dependencies.identityRepository.findIntentById(row.id);
    if (
      intent &&
      routeListContains(
        normalizeMobileRoutesResult(intent.routes, dependencies.gatewayHttpPort),
        route,
      )
    ) {
      return intent;
    }
  }
  return null;
}

function approvedIntentIdForDevice(
  dependencies: SshNoiseAuthorizationDependencies,
  deviceId: string,
  userId: string,
  route: SshGatewayNoiseRoute,
  bootstrapDigest: string,
): string | null {
  const policy = dependencies.policy;
  if (!policy) return null;
  let routeId: string;
  try {
    routeId = sshAuthorizedKeyRouteId(route, policy);
  } catch {
    return null;
  }
  const rows = dependencies.database.prepare(
    `SELECT intent_id FROM mobile_pairing_requests
     WHERE device_id = ? AND user_id = ? AND status = 'approved'
     ORDER BY decided_at DESC LIMIT 16`,
  ).all(deviceId, userId) as Array<{ readonly intent_id?: unknown }>;
  for (const row of rows) {
    if (typeof row.intent_id !== "string") continue;
    const intent = dependencies.identityRepository.findIntentById(row.intent_id);
    if (
      !intent ||
      intent.userId !== userId ||
      intent.gatewayId !== dependencies.gatewayId ||
      !routeListContains(
        normalizeMobileRoutesResult(intent.routes, dependencies.gatewayHttpPort),
        route,
      )
    ) {
      continue;
    }
    if (
      hasActiveAuthorizedKeyLedger(dependencies.database, {
        gatewayId: dependencies.gatewayId,
        deviceId,
        userId,
        intentId: intent.id,
        routeId,
        bootstrapDigest,
      })
    ) {
      return intent.id;
    }
  }
  return null;
}

function hasStoredSshBinding(
  database: DatabaseSync,
  input: {
    readonly deviceId: string;
    readonly userId: string;
    readonly gatewayId: string;
    readonly intentId: string;
    readonly bootstrapDigest: string;
    readonly route: SshGatewayNoiseRoute;
  },
): boolean {
  const row = database.prepare(
    `SELECT 1 AS matched FROM mobile_ssh_pairing_bindings
     WHERE device_id = ? AND intent_id = ? AND user_id = ? AND gateway_id = ?
       AND bootstrap_digest = ? AND host_key_fingerprint = ?
       AND mobile_protocol_port = ? LIMIT 1`,
  ).get(
    input.deviceId,
    input.intentId,
    input.userId,
    input.gatewayId,
    input.bootstrapDigest,
    input.route.hostKeyFingerprint,
    input.route.mobileProtocolPort,
  );
  return row !== undefined;
}

function hasActiveAuthorizedKeyLedger(
  database: DatabaseSync,
  input: {
    readonly gatewayId: string;
    readonly deviceId: string;
    readonly userId: string;
    readonly intentId: string;
    readonly routeId: string;
    readonly bootstrapDigest: string;
  },
): boolean {
  try {
    const row = database.prepare(
      `SELECT 1 AS matched FROM mobile_ssh_authorized_keys AS key
       WHERE key.gateway_id = ? AND key.device_id = ? AND key.user_id = ?
         AND key.intent_id = ? AND key.route_id = ? AND key.bootstrap_digest = ?
         AND key.status = 'active'
         AND NOT EXISTS (
           SELECT 1 FROM mobile_ssh_authorized_key_revocations AS revoked
           WHERE revoked.gateway_id = key.gateway_id
             AND revoked.device_id = key.device_id
             AND revoked.route_id = key.route_id
             AND revoked.reauthorized_at IS NULL
         )
       LIMIT 1`,
    ).get(
      input.gatewayId,
      input.deviceId,
      input.userId,
      input.intentId,
      input.routeId,
      input.bootstrapDigest,
    );
    return row !== undefined;
  } catch {
    return false;
  }
}

function hasApprovedRelayBootstrapBinding(
  database: DatabaseSync,
  input: {
    readonly deviceId: string;
    readonly userId: string;
    readonly gatewayId: string;
    readonly bootstrapDigest: string;
  },
): boolean {
  const row = database.prepare(
    `SELECT 1 AS matched FROM mobile_relay_credentials
     WHERE device_id = ? AND user_id = ? AND gateway_id = ?
       AND bootstrap_digest = ? AND revoked_at IS NULL LIMIT 1`,
  ).get(
    input.deviceId,
    input.userId,
    input.gatewayId,
    input.bootstrapDigest,
  );
  return row !== undefined;
}

function routeListContains(
  validation: ReturnType<typeof normalizeMobileRoutesResult>,
  route: SshGatewayNoiseRoute,
): boolean {
  return (
    validation.ok &&
    validation.routes.some(
      (candidate) => candidate.kind === "ssh" && sameRoute(candidate, route),
    )
  );
}

export function sameRoute(left: MobileRoute, right: SshGatewayNoiseRoute): boolean {
  return (
    left.kind === "ssh" &&
    left.host === right.host &&
    left.port === right.port &&
    left.username === right.username &&
    left.hostKeyFingerprint === right.hostKeyFingerprint &&
    left.mobileProtocolPort === right.mobileProtocolPort
  );
}

function validRuntimeSshRoute(
  route: SshGatewayNoiseRoute,
  gatewayHttpPort: number,
  mobileProtocolPort: number,
): boolean {
  return (
    Number.isSafeInteger(mobileProtocolPort) &&
    mobileProtocolPort >= 1024 &&
    mobileProtocolPort <= 65_535 &&
    mobileProtocolPort !== SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT &&
    route.mobileProtocolPort === mobileProtocolPort &&
    route.mobileProtocolPort !== gatewayHttpPort &&
    route.port !== route.mobileProtocolPort
  );
}

function routeAllowedByPolicy(
  dependencies: SshNoiseAuthorizationDependencies,
  route: SshGatewayNoiseRoute,
): boolean {
  const policy = dependencies.policy;
  if (!policy) return false;
  try {
    assertVerifiedSshDirectPolicy(policy, {
      gatewayHttpPort: dependencies.gatewayHttpPort,
      mobileProtocolPort: dependencies.mobileProtocolPort,
    });
    return sshRouteMatchesPolicy(route, policy);
  } catch {
    return false;
  }
}

function validGatewayHttpPort(value: number): boolean {
  return (
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= 65_535
  );
}

function sameDeviceBundleIdentity(
  bundle: DevicePublicBundle,
  binding: GatewayNoiseBinding,
): boolean {
  return (
    bundle.deviceId === binding.deviceId &&
    bundle.keyEpoch === binding.deviceKeyEpoch &&
    Number.isSafeInteger(bundle.keyEpoch) &&
    bundle.keyEpoch > 0
  );
}

function sameDeviceBundle(
  left: DevicePublicBundle,
  right: DevicePublicBundle,
): boolean {
  return (
    left.version === right.version &&
    left.deviceId === right.deviceId &&
    left.ed25519PublicKey === right.ed25519PublicKey &&
    left.x25519PublicKey === right.x25519PublicKey &&
    left.signingAlgorithm === right.signingAlgorithm &&
    left.encryptionAlgorithm === right.encryptionAlgorithm &&
    left.keyEpoch === right.keyEpoch &&
    left.createdAt === right.createdAt
  );
}

function decodeCanonicalPublicKey(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const bytes = Buffer.from(value, "base64url");
  return bytes.byteLength === 32 && bytes.toString("base64url") === value
    ? Uint8Array.from(bytes)
    : null;
}

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}
