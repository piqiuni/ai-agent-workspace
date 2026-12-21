import crypto from "node:crypto";

import {
  SSH_DIRECT_HOST_KEY_ALGORITHMS,
  type SshDirectHostKeyAlgorithm,
  type SshHostKeyObservation,
  type SshHostKeyPin,
} from "./types.js";
import { sshDirectPolicyError } from "./errors.js";

const SHA256_PREFIX = /^sha256:/i;
const HEX_SHA256 = /^[0-9a-f]{64}$/i;
const BASE64_SHA256 = /^[A-Za-z0-9+/_-]{43}={0,1}$/;

export function isSupportedSshHostKeyAlgorithm(
  value: unknown,
): value is SshDirectHostKeyAlgorithm {
  return (
    typeof value === "string" &&
    (SSH_DIRECT_HOST_KEY_ALGORITHMS as readonly string[]).includes(value)
  );
}

function decodeSha256Fingerprint(raw: string): Buffer | null {
  if (HEX_SHA256.test(raw)) {
    return Buffer.from(raw, "hex");
  }
  if (!BASE64_SHA256.test(raw)) return null;
  const unpadded = raw.replace(/=+$/, "").replace(/-/g, "+").replace(/_/g, "/");
  if (unpadded.length !== 43) return null;
  const decoded = Buffer.from(`${unpadded}=`, "base64");
  if (decoded.length !== 32) return null;
  const canonical = decoded.toString("base64").replace(/=+$/, "");
  const supplied = raw.replace(/=+$/, "").replace(/-/g, "+").replace(/_/g, "/");
  return canonical === supplied ? decoded : null;
}

/**
 * Accepts an OpenSSH SHA256 fingerprint (standard or URL-safe base64) or a
 * 64-character SHA-256 hex digest, and returns the canonical OpenSSH form.
 */
export function normalizeSshHostKeyFingerprint(value: unknown): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 256) {
    throw sshDirectPolicyError("ssh_host_key_fingerprint_invalid");
  }
  const raw = value.trim();
  if (raw !== value) {
    throw sshDirectPolicyError("ssh_host_key_fingerprint_invalid");
  }
  const withoutPrefix = SHA256_PREFIX.test(raw) ? raw.slice(7) : raw;
  const decoded = decodeSha256Fingerprint(withoutPrefix);
  if (!decoded) {
    throw sshDirectPolicyError("ssh_host_key_fingerprint_invalid");
  }
  return `SHA256:${decoded.toString("base64").replace(/=+$/, "")}`;
}

export function normalizeSshHostKeyPin(pin: SshHostKeyPin): {
  algorithm: SshDirectHostKeyAlgorithm;
  fingerprint: string;
} {
  if (!isSupportedSshHostKeyAlgorithm(pin.algorithm)) {
    throw sshDirectPolicyError("ssh_host_key_algorithm_unsupported");
  }
  return {
    algorithm: pin.algorithm,
    fingerprint: normalizeSshHostKeyFingerprint(pin.fingerprint),
  };
}

/**
 * Compares a native host-key observation with the pairing-time pin. Any
 * mismatch, unsupported algorithm, or malformed fingerprint fails closed.
 */
export function verifyPinnedSshHostKey(
  observation: SshHostKeyObservation,
  pin: SshHostKeyPin,
): boolean {
  if (!isSupportedSshHostKeyAlgorithm(observation.algorithm)) return false;
  try {
    const normalizedPin = normalizeSshHostKeyPin(pin);
    if (observation.algorithm !== normalizedPin.algorithm) return false;
    const expected = Buffer.from(normalizedPin.fingerprint.slice(7), "base64");
    const actual = Buffer.from(
      normalizeSshHostKeyFingerprint(observation.fingerprint).slice(7),
      "base64",
    );
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}
