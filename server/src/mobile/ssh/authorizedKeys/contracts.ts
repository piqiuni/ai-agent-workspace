import type { DatabaseSync } from "node:sqlite";
import type { DevicePublicBundle } from "../../../deviceTranscript.js";
import type { MobileIdentityRepository } from "../../identity/repository.js";
import type {
  GatewayPublicBundle,
  MobileGrant,
  MobilePairingBootstrap,
  MobileRoute,
} from "../../identity/types.js";
import type { SshDirectPolicy } from "../types.js";

export const SSH_AUTHORIZED_KEY_PROOF_DOMAIN =
  "ai-agent-workspace/mobile-ssh-authorized-key/v1\0";
export const SSH_AUTHORIZED_KEY_COMMENT_PREFIX = "sovrel-ssh-direct-v1";
export const SSH_DIRECT_AUTHORIZED_KEYS_FILE_ENV =
  "SOVREL_MOBILE_SSH_DIRECT_AUTHORIZED_KEYS_FILE";

export type SshAuthorizedKeyErrorCode =
  | "invalid_request"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "ssh_key_revoked"
  | "ssh_key_provisioning_failed"
  | "keystore_unavailable";

export class SshAuthorizedKeyProvisionerError extends Error {
  readonly code: SshAuthorizedKeyErrorCode;
  readonly httpStatus: number;
  readonly retryable: boolean;

  constructor(
    code: SshAuthorizedKeyErrorCode,
    message: string,
    options: { readonly httpStatus?: number; readonly retryable?: boolean } = {},
  ) {
    super(message);
    this.name = "SshAuthorizedKeyProvisionerError";
    this.code = code;
    this.httpStatus = options.httpStatus ?? defaultStatus(code);
    this.retryable =
      options.retryable ?? (code === "keystore_unavailable" || code === "ssh_key_provisioning_failed");
  }
}

export interface SshAuthorizedKeyBindingInput {
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly bootstrapDigest: string;
  readonly route: MobileRoute;
  readonly routeHandle: string;
  readonly keyHandle: string;
  readonly publicKey: string;
}

export interface SshPairingAuthorizedKeyRequest extends SshAuthorizedKeyBindingInput {
  readonly bootstrap: MobilePairingBootstrap;
  readonly devicePublicBundle: DevicePublicBundle;
  readonly requestedGrants: readonly MobileGrant[];
  readonly nonce: string;
  readonly issuedAt: number;
  readonly signature: string;
  readonly mutationSignature: string;
}

export interface SshDeviceAuthorizedKeyRequest extends SshAuthorizedKeyBindingInput {
  readonly action: "upsert" | "remove";
  readonly nonce: string;
  readonly issuedAt: number;
  readonly signature: string;
}

export interface SshOwnerAuthorizedKeyRequest extends SshAuthorizedKeyBindingInput {
  readonly actorUserId: string;
  readonly operationId?: string;
}

export interface SshAuthorizedKeyProofPayload {
  readonly v: 1;
  readonly type: "mobile-ssh-authorized-key";
  readonly action: "upsert" | "remove";
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly bootstrapDigest: string;
  readonly route: MobileRoute;
  readonly routeHandle: string;
  readonly keyHandle: string;
  readonly publicKey: string;
  readonly issuedAt: number;
  readonly nonce: string;
}

export interface SshAuthorizedKeyBindingView {
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly routeId: string;
  readonly routeHandle: string;
  readonly keyHandle: string;
  readonly keyFingerprint: string;
  readonly status: "active" | "removal_pending";
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SshAuthorizedKeyProvisionerOptions {
  readonly database: DatabaseSync;
  readonly repository: MobileIdentityRepository;
  readonly gatewayId: string;
  readonly gatewayPublicBundle: GatewayPublicBundle;
  readonly gatewayKeyEpoch: number;
  readonly gatewayHttpPort: number;
  readonly mobileProtocolPort: number;
  readonly policy: SshDirectPolicy;
  readonly authorizedKeysPath: string;
  readonly now?: () => number;
  readonly randomUUID?: () => string;
}

export interface StoredAuthorizedKeyRow {
  readonly gateway_id: string;
  readonly device_id: string;
  readonly user_id: string;
  readonly intent_id: string;
  readonly bootstrap_digest: string;
  readonly route_id: string;
  readonly route_handle: string;
  readonly key_handle: string;
  readonly key_fingerprint: string;
  readonly public_key: string;
  readonly route_json: string;
  readonly status: "upsert_pending" | "active" | "removal_pending" | "removed";
  readonly removal_reason: string | null;
  readonly created_at: number;
  readonly updated_at: number;
  readonly removed_at: number | null;
}

export interface StoredAuthorizedKeyRouteRevocationRow {
  readonly gateway_id: string;
  readonly device_id: string;
  readonly user_id: string;
  readonly route_id: string;
  readonly route_handle: string;
  readonly reason: string;
  readonly revoked_by: string;
  readonly revoked_at: number;
  readonly operation_id: string | null;
  readonly reauthorized_at: number | null;
  readonly reauthorized_by: string | null;
  readonly reauthorization_operation_id: string | null;
}

export interface ResolvedAuthorizedKeyBinding {
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly userId: string;
  readonly intentId: string;
  readonly bootstrapDigest: string;
  readonly route: Extract<MobileRoute, { readonly kind: "ssh" }>;
  readonly routeId: string;
  readonly routeHandle: string;
  readonly keyHandle: string;
  readonly publicKey: string;
  readonly keyFingerprint: string;
  readonly line: string;
}

export function ensureSshAuthorizedKeySchema(database: DatabaseSync): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS mobile_ssh_authorized_keys (
  gateway_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  intent_id TEXT NOT NULL,
  bootstrap_digest TEXT NOT NULL CHECK (length(bootstrap_digest) = 64),
  route_id TEXT NOT NULL,
  route_handle TEXT NOT NULL,
  key_handle TEXT NOT NULL,
  key_fingerprint TEXT NOT NULL,
  public_key TEXT NOT NULL,
  route_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'upsert_pending', 'active', 'removal_pending', 'removed'
  )),
  removal_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  removed_at INTEGER,
  PRIMARY KEY (gateway_id, device_id, route_id, key_handle)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mobile_ssh_authorized_keys_live_route
  ON mobile_ssh_authorized_keys(gateway_id, device_id, route_id)
  WHERE status IN ('upsert_pending', 'active');
CREATE INDEX IF NOT EXISTS idx_mobile_ssh_authorized_keys_device
  ON mobile_ssh_authorized_keys(gateway_id, device_id, status);

CREATE TABLE IF NOT EXISTS mobile_ssh_authorized_key_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  gateway_id TEXT,
  device_id TEXT,
  route_id TEXT,
  key_fingerprint TEXT,
  key_handle TEXT,
  action TEXT NOT NULL CHECK (action IN ('upsert', 'remove', 'reconcile')),
  result TEXT NOT NULL,
  reason TEXT,
  operation_id TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mobile_ssh_authorized_key_audit_user
  ON mobile_ssh_authorized_key_audit(user_id, at);
CREATE TRIGGER IF NOT EXISTS mobile_ssh_authorized_key_audit_no_update
BEFORE UPDATE ON mobile_ssh_authorized_key_audit
BEGIN
  SELECT RAISE(ABORT, 'mobile_ssh_authorized_key_audit is append-only');
END;
CREATE TRIGGER IF NOT EXISTS mobile_ssh_authorized_key_audit_no_delete
BEFORE DELETE ON mobile_ssh_authorized_key_audit
BEGIN
  SELECT RAISE(ABORT, 'mobile_ssh_authorized_key_audit is append-only');
END;

CREATE TABLE IF NOT EXISTS mobile_ssh_authorized_key_revocations (
  gateway_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  route_handle TEXT NOT NULL,
  reason TEXT NOT NULL,
  revoked_by TEXT NOT NULL,
  revoked_at INTEGER NOT NULL,
  operation_id TEXT,
  reauthorized_at INTEGER,
  reauthorized_by TEXT,
  reauthorization_operation_id TEXT,
  PRIMARY KEY (gateway_id, device_id, route_id)
);
CREATE INDEX IF NOT EXISTS idx_mobile_ssh_authorized_key_revocations_active
  ON mobile_ssh_authorized_key_revocations(gateway_id, device_id, route_id)
  WHERE reauthorized_at IS NULL;
`);
  const auditColumns = database.prepare(
    "PRAGMA table_info(mobile_ssh_authorized_key_audit)",
  ).all() as Array<{ readonly name?: unknown }>;
  if (!auditColumns.some((column) => column.name === "key_handle")) {
    database.exec("ALTER TABLE mobile_ssh_authorized_key_audit ADD COLUMN key_handle TEXT");
  }
  database.exec(`
CREATE INDEX IF NOT EXISTS idx_mobile_ssh_authorized_key_audit_binding
  ON mobile_ssh_authorized_key_audit(
    gateway_id, device_id, route_id, key_handle, action, result
  );
`);
}

function defaultStatus(code: SshAuthorizedKeyErrorCode): number {
  switch (code) {
    case "forbidden":
      return 403;
    case "not_found":
      return 404;
    case "conflict":
    case "ssh_key_revoked":
      return 409;
    case "keystore_unavailable":
    case "ssh_key_provisioning_failed":
      return 503;
    case "invalid_request":
      return 400;
  }
}
