import crypto from "node:crypto";

export const RELAY_CREDENTIAL_TTL_MS = 15 * 60_000;
export const RELAY_RECOVERY_TTL_MS = 30 * 24 * 60 * 60_000;
export const RELAY_RECOVERY_ROTATE_MARGIN_MS = 7 * 24 * 60 * 60_000;

const RELAY_SEED_SALT = Buffer.from("sovrel-relay-join-v1\0", "utf8");
const RELAY_MOBILE_SALT = Buffer.from("sovrel-relay-epoch-v1\0", "utf8");
const RELAY_RECOVERY_SALT = Buffer.from("sovrel-relay-recovery-v1\0", "utf8");
const RELAY_GATEWAY_SALT = Buffer.from("sovrel-relay-gateway-v1\0", "utf8");
const GATEWAY_ID_PATTERN =
  /^gw:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ROUTE_ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

function decodePairingCode(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(value)) {
    throw new TypeError("invalid mobile pairing code");
  }
  const decoded = Buffer.from(value, "base64url");
  if (
    decoded.byteLength < 24 ||
    decoded.byteLength > 96 ||
    decoded.toString("base64url") !== value
  ) {
    throw new TypeError("invalid mobile pairing code");
  }
  return decoded;
}

function validateBinding(gatewayId: string, routeId: string): void {
  if (!GATEWAY_ID_PATTERN.test(gatewayId) || !ROUTE_ID_PATTERN.test(routeId)) {
    throw new TypeError("invalid mobile relay binding");
  }
}

function expand(ikm: Buffer, salt: Buffer, info: string): Buffer {
  return Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from(info, "utf8"), 32));
}

/**
 * Bytes in this result are the epoch-0 mobile Relay credential. They are also
 * the root from which bounded epoch and recovery credentials are derived.
 */
export function deriveRelaySeed(
  pairingCode: string,
  gatewayId: string,
  routeId: string,
): Buffer {
  validateBinding(gatewayId, routeId);
  return expand(
    decodePairingCode(pairingCode),
    RELAY_SEED_SALT,
    `sovrel-relay-join-token-v1\0${gatewayId}\0${routeId}`,
  );
}

export function deriveRelayEpochCredential(
  seed: Buffer,
  gatewayId: string,
  routeId: string,
  epoch: number,
  kind: "mobile" | "recovery",
): Buffer {
  validateBinding(gatewayId, routeId);
  if (
    seed.byteLength !== 32 ||
    !Number.isSafeInteger(epoch) ||
    epoch < (kind === "mobile" ? 0 : 1) ||
    epoch > 0xffff_ffff
  ) {
    throw new TypeError("invalid mobile relay credential epoch");
  }
  if (kind === "mobile" && epoch === 0) return Buffer.from(seed);
  const salt = kind === "mobile" ? RELAY_MOBILE_SALT : RELAY_RECOVERY_SALT;
  const domain =
    kind === "mobile"
      ? "sovrel-relay-mobile-credential-v1\0"
      : "sovrel-relay-mobile-recovery-v1\0";
  return expand(seed, salt, `${domain}${gatewayId}\0${routeId}\0${epoch}`);
}

export function deriveGatewayRelayCredential(
  gatewaySeed: Buffer,
  gatewayId: string,
  routeId: string,
): Buffer {
  validateBinding(gatewayId, routeId);
  if (gatewaySeed.byteLength !== 32) {
    throw new TypeError("invalid gateway relay credential seed");
  }
  return expand(
    gatewaySeed,
    RELAY_GATEWAY_SALT,
    `sovrel-relay-gateway-credential-v1\0${gatewayId}\0${routeId}\x001`,
  );
}

export function hashRelayCredential(credential: Uint8Array): Buffer {
  return crypto.createHash("sha256").update(credential).digest();
}

export function sameCredentialHash(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && crypto.timingSafeEqual(left, right);
}
