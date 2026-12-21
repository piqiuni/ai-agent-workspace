import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import type { GatewayPublicBundle } from "../identity/types.js";
import { gatewayKeyFingerprint } from "../identity/validation.js";
import { decryptRelaySecret, encryptRelaySecret } from "../relay/crypto.js";

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

export interface MobileGatewayIdentity {
  readonly gatewayId: string;
  readonly displayName: string;
  readonly publicBundle: GatewayPublicBundle;
  readonly keyFingerprint: string;
  readonly keyEpoch: number;
  readonly createdAt: number;
  readonly ed25519Seed: Buffer;
  readonly x25519Seed: Buffer;
}

interface StoredGatewayRow {
  readonly gateway_id: string;
  readonly display_name: string;
  readonly ed25519_seed_envelope: string;
  readonly x25519_seed_envelope: string;
  readonly key_epoch: number;
  readonly created_at: number;
}

export function ensureMobileGatewayIdentitySchema(database: DatabaseSync): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS mobile_gateway_identity (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  gateway_id TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  ed25519_seed_envelope TEXT NOT NULL,
  x25519_seed_envelope TEXT NOT NULL,
  key_epoch INTEGER NOT NULL CHECK (key_epoch >= 1),
  created_at INTEGER NOT NULL
);
`);
}

export function loadOrCreateMobileGatewayIdentity(
  database: DatabaseSync,
  masterSecret: Buffer,
  options: {
    readonly displayName?: string;
    readonly now?: () => number;
    readonly randomBytes?: (size: number) => Buffer;
  } = {},
): MobileGatewayIdentity {
  ensureMobileGatewayIdentitySchema(database);
  let row = readIdentityRow(database);
  if (!row) {
    const randomBytes = options.randomBytes ?? ((size) => crypto.randomBytes(size));
    const gatewayId = `gw:v1:${crypto.randomUUID()}`;
    const displayName = options.displayName?.trim() || "Sovrel Gateway";
    const ed25519Seed = randomBytes(32);
    const x25519Seed = randomBytes(32);
    const now = (options.now ?? Date.now)();
    try {
      database.prepare(
        `INSERT OR IGNORE INTO mobile_gateway_identity
           (singleton, gateway_id, display_name, ed25519_seed_envelope,
            x25519_seed_envelope, key_epoch, created_at)
         VALUES (1, ?, ?, ?, ?, 1, ?)`,
      ).run(
        gatewayId,
        displayName,
        encryptRelaySecret(ed25519Seed, masterSecret, `mobile-gateway-ed25519-v1\0${gatewayId}`),
        encryptRelaySecret(x25519Seed, masterSecret, `mobile-gateway-x25519-v1\0${gatewayId}`),
        now,
      );
    } finally {
      ed25519Seed.fill(0);
      x25519Seed.fill(0);
    }
    row = readIdentityRow(database);
  }
  if (!row) throw new Error("mobile gateway identity could not be initialized");
  const ed25519Seed = decryptRelaySecret(
    row.ed25519_seed_envelope,
    masterSecret,
    `mobile-gateway-ed25519-v1\0${row.gateway_id}`,
  );
  const x25519Seed = decryptRelaySecret(
    row.x25519_seed_envelope,
    masterSecret,
    `mobile-gateway-x25519-v1\0${row.gateway_id}`,
  );
  if (ed25519Seed.byteLength !== 32 || x25519Seed.byteLength !== 32) {
    ed25519Seed.fill(0);
    x25519Seed.fill(0);
    throw new Error("mobile gateway identity key length is invalid");
  }
  const bundle = gatewayPublicBundle(
    row.gateway_id,
    ed25519Seed,
    x25519Seed,
    row.key_epoch,
    row.created_at,
  );
  return Object.freeze({
    gatewayId: row.gateway_id,
    displayName: row.display_name,
    publicBundle: bundle,
    keyFingerprint: gatewayKeyFingerprint(bundle),
    keyEpoch: row.key_epoch,
    createdAt: row.created_at,
    ed25519Seed,
    x25519Seed,
  });
}

function readIdentityRow(database: DatabaseSync): StoredGatewayRow | undefined {
  return database.prepare(
    `SELECT gateway_id, display_name, ed25519_seed_envelope, x25519_seed_envelope,
            key_epoch, created_at
     FROM mobile_gateway_identity WHERE singleton = 1`,
  ).get() as StoredGatewayRow | undefined;
}

function gatewayPublicBundle(
  gatewayId: string,
  ed25519Seed: Buffer,
  x25519Seed: Buffer,
  keyEpoch: number,
  createdAt: number,
): GatewayPublicBundle {
  const edPrivate = crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, ed25519Seed]),
    format: "der",
    type: "pkcs8",
  });
  const xPrivate = crypto.createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, x25519Seed]),
    format: "der",
    type: "pkcs8",
  });
  const edJwk = crypto.createPublicKey(edPrivate).export({ format: "jwk" }) as { x?: string };
  const xJwk = crypto.createPublicKey(xPrivate).export({ format: "jwk" }) as { x?: string };
  if (!edJwk.x || !xJwk.x) {
    throw new Error("mobile gateway identity public key derivation failed");
  }
  return {
    version: "gateway-public-bundle-v1",
    gatewayId,
    ed25519PublicKey: edJwk.x,
    x25519PublicKey: xJwk.x,
    signingAlgorithm: "Ed25519",
    encryptionAlgorithm: "X25519",
    keyEpoch,
    createdAt,
  };
}
