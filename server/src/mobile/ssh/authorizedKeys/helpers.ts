import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { canonicalJson } from "../../identity/canonical.js";
import type { MobileRoute } from "../../identity/types.js";
import { renderRestrictedAuthorizedKey } from "../opensshConfig.js";
import { sshRouteMatchesPolicy } from "../policy.js";
import type { SshDirectPolicy } from "../types.js";
import {
  SSH_AUTHORIZED_KEY_COMMENT_PREFIX,
  SSH_AUTHORIZED_KEY_PROOF_DOMAIN,
  SshAuthorizedKeyProvisionerError,
  type SshAuthorizedKeyProofPayload,
} from "./contracts.js";

const MAX_AUTHORIZED_KEYS_BYTES = 1024 * 1024;
const PUBLIC_KEY = /^ssh-ed25519 ([A-Za-z0-9+/]+={0,2})$/;

export function sshAuthorizedKeyProofTranscript(payload: SshAuthorizedKeyProofPayload): Buffer {
  return Buffer.concat([
    Buffer.from(SSH_AUTHORIZED_KEY_PROOF_DOMAIN, "utf8"),
    Buffer.from(canonicalJson(JSON.parse(JSON.stringify(payload))), "utf8"),
  ]);
}

export function sshPublicKeyFingerprint(publicKey: string): string {
  const blob = parseRestrictedPublicKey(publicKey);
  return `SHA256:${crypto.createHash("sha256").update(blob).digest("base64").replace(/=+$/u, "")}`;
}

export function renderAuthorizedKeyBindingLine(input: {
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly bootstrapDigest: string;
  readonly routeId: string;
  readonly routeHandle: string;
  readonly keyHandle: string;
  readonly keyFingerprint: string;
  readonly publicKey: string;
}, gatewayHttpPort: number, mobileProtocolPort: number): string {
  const bindingDigest = crypto
    .createHash("sha256")
    .update(
      [
        "ssh-authorized-key-binding-v1",
        input.gatewayId,
        input.deviceId,
        input.bootstrapDigest,
        input.routeId,
        input.routeHandle,
        input.keyHandle,
        input.keyFingerprint,
      ].join("\0"),
      "utf8",
    )
    .digest("hex");
  return [
    renderRestrictedAuthorizedKey(input.publicKey, mobileProtocolPort, gatewayHttpPort),
    SSH_AUTHORIZED_KEY_COMMENT_PREFIX,
    `gw=${input.gatewayId}`,
    `dev=${input.deviceId}`,
    `route=${input.routeId}`,
    `key=${input.keyFingerprint}`,
    `digest=${bindingDigest}`,
  ].join(" ");
}

export function sshAuthorizedKeyRouteId(route: MobileRoute, policy: SshDirectPolicy): string {
  if (route.kind !== "ssh" || !sshRouteMatchesPolicy(route, policy)) {
    throw new SshAuthorizedKeyProvisionerError(
      "invalid_request",
      "SSH route is not authorized by the verified policy",
      { httpStatus: 403 },
    );
  }
  return crypto
    .createHash("sha256")
    .update(
      [
        "ssh-route-v1",
        route.host,
        String(route.port),
        route.username,
        policy.descriptor.hostKeyAlgorithm,
        route.hostKeyFingerprint,
        String(route.mobileProtocolPort),
      ].join("\0"),
      "utf8",
    )
    .digest("hex");
}

export function validateAuthorizedKeysPath(input: unknown): string {
  if (typeof input !== "string" || input.length === 0 || input.length > 260 || input.includes("\0")) {
    throw new SshAuthorizedKeyProvisionerError("invalid_request", "authorized_keys path is invalid");
  }
  const resolved = path.resolve(input);
  if (resolved !== input || !path.isAbsolute(input) || path.basename(resolved) !== "authorized_keys") {
    throw new SshAuthorizedKeyProvisionerError(
      "invalid_request",
      "authorized_keys path must be absolute and end in authorized_keys",
    );
  }
  const stat = safeLstat(resolved);
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_AUTHORIZED_KEYS_BYTES)) {
    throw new SshAuthorizedKeyProvisionerError(
      "invalid_request",
      "authorized_keys path is not a safe regular file",
    );
  }
  if (!safeLstat(path.dirname(resolved))?.isDirectory()) {
    throw new SshAuthorizedKeyProvisionerError(
      "invalid_request",
      "authorized_keys parent directory does not exist",
    );
  }
  return resolved;
}

export function readAuthorizedKeysFile(filePath: string): string {
  const stat = safeLstat(filePath);
  if (!stat) return "";
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_AUTHORIZED_KEYS_BYTES) {
    throw new SshAuthorizedKeyProvisionerError(
      "keystore_unavailable",
      "authorized_keys path is unsafe",
    );
  }
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    if (raw.includes("\0")) throw new Error("NUL byte");
    return raw;
  } catch (error) {
    if (error instanceof SshAuthorizedKeyProvisionerError) throw error;
    throw new SshAuthorizedKeyProvisionerError(
      "keystore_unavailable",
      "authorized_keys could not be read",
    );
  }
}

export function writeAuthorizedKeysFile(
  filePath: string,
  content: string,
  randomUUID: () => string,
): void {
  const parent = path.dirname(filePath);
  const tempPath = path.join(parent, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  let descriptor: number | null = null;
  try {
    if (!safeLstat(parent)?.isDirectory()) throw new Error("parent missing");
    descriptor = fs.openSync(tempPath, "wx", 0o600);
    fs.writeFileSync(descriptor, content, "utf8");
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = null;
    fs.renameSync(tempPath, filePath);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Windows ACLs are managed separately; POSIX permissions are applied.
    }
  } catch {
    if (descriptor !== null) {
      try {
        fs.closeSync(descriptor);
      } catch {
        // Preserve the primary write failure.
      }
    }
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Temporary-file cleanup is best effort.
    }
    throw new SshAuthorizedKeyProvisionerError(
      "keystore_unavailable",
      "authorized_keys could not be updated atomically",
    );
  }
}

function parseRestrictedPublicKey(publicKey: string): Buffer {
  if (
    typeof publicKey !== "string" ||
    publicKey.length > 4096 ||
    publicKey.trim() !== publicKey ||
    /[\u0000-\u001f\u007f]/u.test(publicKey)
  ) {
    throw new SshAuthorizedKeyProvisionerError("invalid_request", "SSH public key is invalid");
  }
  const match = PUBLIC_KEY.exec(publicKey);
  if (!match) {
    throw new SshAuthorizedKeyProvisionerError(
      "invalid_request",
      "SSH public key algorithm or encoding is unsupported",
    );
  }
  const encoded = match[1]!;
  const blob = Buffer.from(encoded, "base64");
  if (blob.length < 51 || blob.toString("base64") !== encoded) {
    throw new SshAuthorizedKeyProvisionerError("invalid_request", "SSH public key encoding is invalid");
  }
  const algorithmLength = blob.readUInt32BE(0);
  const algorithm = blob.subarray(4, 4 + algorithmLength).toString("ascii");
  const keyOffset = 4 + algorithmLength;
  if (algorithm !== "ssh-ed25519" || keyOffset + 4 + 32 !== blob.length) {
    throw new SshAuthorizedKeyProvisionerError("invalid_request", "SSH public key structure is invalid");
  }
  const keyLength = blob.readUInt32BE(keyOffset);
  const key = blob.subarray(keyOffset + 4);
  if (keyLength !== 32 || key.length !== 32 || key.every((byte) => byte === 0)) {
    throw new SshAuthorizedKeyProvisionerError("invalid_request", "SSH public key material is invalid");
  }
  return blob;
}

function safeLstat(filePath: string): fs.Stats | null {
  try {
    return fs.lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new SshAuthorizedKeyProvisionerError(
      "keystore_unavailable",
      "authorized_keys path could not be inspected",
    );
  }
}
