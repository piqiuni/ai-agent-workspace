import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import express, { type Request, type Response } from "express";

export const RELAY_CONTROL_AUTH_DOMAIN = "sovrel-relay-join-auth/v1";
export const RELAY_CONTROL_HEADERS = Object.freeze({
  timestamp: "x-sovrel-relay-timestamp",
  nonce: "x-sovrel-relay-nonce",
  signature: "x-sovrel-relay-signature",
});
const ROUTE_ID = /^[A-Za-z0-9_-]{16,128}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const BASE64URL_32 = /^[A-Za-z0-9_-]{43}$/;
const NONCE = /^[A-Za-z0-9_-]{16,128}$/;
const MAX_CLOCK_SKEW_MS = 30_000;
const MAX_NONCE_CACHE = 8_192;

export interface RelayControlAuthorizationRequest {
  readonly connectionId: string;
  readonly role: "gateway" | "mobile";
  readonly routeId: string;
  readonly credentialSha256: Buffer;
  readonly remoteAddress: string | null;
}

export type RelayControlAuthorizer = (
  request: RelayControlAuthorizationRequest,
) => { readonly allowed: boolean } | Promise<{ readonly allowed: boolean }>;

export interface MobileRelayControlRouterOptions {
  readonly secret: Buffer | null;
  readonly authorize: RelayControlAuthorizer;
  readonly now?: () => number;
}

interface ControlBody {
  readonly v: 1;
  readonly connectionId: string;
  readonly role: "gateway" | "mobile";
  readonly routeId: string;
  readonly credentialSha256: string;
  readonly remoteAddress: string | null;
}

export function canonicalRelayControlBody(input: ControlBody): string {
  return JSON.stringify({
    v: 1,
    connectionId: input.connectionId,
    role: input.role,
    routeId: input.routeId,
    credentialSha256: input.credentialSha256,
    remoteAddress: input.remoteAddress,
  });
}

export function relayControlSignature(
  secret: Buffer,
  timestamp: string,
  nonce: string,
  canonicalBody: string,
): string {
  return crypto
    .createHmac("sha256", secret)
    .update(`${RELAY_CONTROL_AUTH_DOMAIN}\n${timestamp}\n${nonce}\n${canonicalBody}`, "utf8")
    .digest("base64url");
}

export function loadMobileRelayControlSecret(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const inline = env.SOVREL_RELAY_CONTROL_SECRET?.trim();
  const file = env.SOVREL_RELAY_CONTROL_SECRET_FILE?.trim();
  if (inline && file) {
    throw new Error("set only one of SOVREL_RELAY_CONTROL_SECRET or SOVREL_RELAY_CONTROL_SECRET_FILE");
  }
  let raw: string | null = null;
  if (inline) raw = inline;
  else if (file) {
    try {
      raw = readFileSync(file, "utf8").replace(/[\r\n]+$/u, "");
    } catch {
      throw new Error("SOVREL_RELAY_CONTROL_SECRET_FILE is unreadable");
    }
  }
  if (raw === null) return null;
  const secret = Buffer.from(raw, "utf8");
  if (secret.byteLength < 32 || secret.byteLength > 4096) {
    throw new Error("Relay control shared secret must contain 32 to 4096 bytes");
  }
  return secret;
}

export function createMobileRelayControlRouter(
  options: MobileRelayControlRouterOptions,
): express.Router {
  if (options.secret && (options.secret.byteLength < 32 || options.secret.byteLength > 4096)) {
    throw new RangeError("Relay control shared secret must contain 32 to 4096 bytes");
  }
  const now = options.now ?? Date.now;
  const seenNonces = new Map<string, number>();
  const router = express.Router();

  router.post("/authorize", async (req: Request, res: Response) => {
    if (!options.secret) {
      res.status(503).json({ allowed: false, error: "relay_control_unavailable" });
      return;
    }
    const body = parseBody(req.body);
    const timestamp = singleHeader(req, RELAY_CONTROL_HEADERS.timestamp);
    const nonce = singleHeader(req, RELAY_CONTROL_HEADERS.nonce);
    const signature = singleHeader(req, RELAY_CONTROL_HEADERS.signature);
    const current = now();
    if (
      !body ||
      !timestamp ||
      !/^\d{1,16}$/u.test(timestamp) ||
      Math.abs(current - Number(timestamp)) > MAX_CLOCK_SKEW_MS ||
      !nonce ||
      !NONCE.test(nonce) ||
      !signature ||
      !BASE64URL_32.test(signature)
    ) {
      res.status(401).json({ allowed: false, error: "relay_control_unauthorized" });
      return;
    }
    const expected = relayControlSignature(
      options.secret,
      timestamp,
      nonce,
      canonicalRelayControlBody(body),
    );
    const actual = Buffer.from(signature, "utf8");
    const wanted = Buffer.from(expected, "utf8");
    if (actual.byteLength !== wanted.byteLength || !crypto.timingSafeEqual(actual, wanted)) {
      res.status(401).json({ allowed: false, error: "relay_control_unauthorized" });
      return;
    }
    pruneNonces(seenNonces, current);
    if (seenNonces.has(nonce)) {
      res.status(403).json({ allowed: false, error: "relay_control_replay" });
      return;
    }
    seenNonces.set(nonce, current + MAX_CLOCK_SKEW_MS * 2);
    try {
      const result = await options.authorize({
        connectionId: body.connectionId,
        role: body.role,
        routeId: body.routeId,
        credentialSha256: Buffer.from(body.credentialSha256, "hex"),
        remoteAddress: body.remoteAddress,
      });
      res.json({ allowed: result.allowed === true });
    } catch {
      res.status(503).json({ allowed: false, error: "relay_control_failed" });
    }
  });

  return router;
}

function singleHeader(req: Request, name: string): string | null {
  const value = req.headers[name];
  return typeof value === "string" && value.length > 0 && value.length <= 256 ? value : null;
}

function parseBody(value: unknown): ControlBody | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== 6 ||
    record.v !== 1 ||
    typeof record.connectionId !== "string" ||
    record.connectionId.length < 1 ||
    record.connectionId.length > 128 ||
    (record.role !== "gateway" && record.role !== "mobile") ||
    typeof record.routeId !== "string" ||
    !ROUTE_ID.test(record.routeId) ||
    typeof record.credentialSha256 !== "string" ||
    !SHA256_HEX.test(record.credentialSha256) ||
    (record.remoteAddress !== null &&
      (typeof record.remoteAddress !== "string" || record.remoteAddress.length > 128))
  ) {
    return null;
  }
  return {
    v: 1,
    connectionId: record.connectionId,
    role: record.role,
    routeId: record.routeId,
    credentialSha256: record.credentialSha256,
    remoteAddress: record.remoteAddress,
  };
}

function pruneNonces(seen: Map<string, number>, now: number): void {
  for (const [nonce, expiresAt] of seen) {
    if (expiresAt <= now) seen.delete(nonce);
  }
  while (seen.size >= MAX_NONCE_CACHE) {
    const oldest = seen.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    seen.delete(oldest);
  }
}
