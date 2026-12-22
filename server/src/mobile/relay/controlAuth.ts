import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";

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
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_CLOCK_SKEW_MS = 30_000;
const MAX_NONCE_CACHE = 8_192;
const MAX_CONTROL_BODY_BYTES = 1024;
const DEFAULT_RATE_LIMIT = Object.freeze({
  windowMs: 60_000,
  maxRequests: 600,
  invalidMaxAttempts: 120,
  maxKeys: 4_096,
});
const WINDOWS_ACL_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "$path=$env:SOVREL_PROTECTED_FILE_PATH",
  "$drive=[System.IO.Path]::GetPathRoot($path)",
  String.raw`if ($drive -notmatch '^[A-Za-z]:\\$') { throw 'unsupported volume root' }`,
  String.raw`$disk=Get-CimInstance Win32_LogicalDisk -Filter ("DeviceID='" + $drive.TrimEnd('\') + "'")`,
  "if ($null -eq $disk) { throw 'volume lookup failed' }",
  "$serial=[Convert]::ToUInt32([string]$disk.VolumeSerialNumber,16)",
  "$stream=[System.IO.File]::Open($path,[System.IO.FileMode]::Open,[System.IO.FileAccess]::Read,[System.IO.FileShare]::Read)",
  "try {",
  "$acl=[System.IO.FileSystemAclExtensions]::GetAccessControl($stream)",
  "$sections=[System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Group -bor [System.Security.AccessControl.AccessControlSections]::Access",
  "$sddl=$acl.GetSecurityDescriptorSddlForm($sections)",
  "$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
  "$idText=(& fsutil.exe file queryfileid $path) -join ' '",
  "if ($LASTEXITCODE -ne 0) { throw 'file id lookup failed' }",
  String.raw`$match=[regex]::Match($idText,'0x([0-9A-Fa-f]+)')`,
  "if (-not $match.Success) { throw 'file id parse failed' }",
  "$fileId=[System.Numerics.BigInteger]::Parse($match.Groups[1].Value,[System.Globalization.NumberStyles]::HexNumber).ToString()",
  "[Console]::Out.Write((@{sddl=$sddl;userSid=$sid;volumeSerialNumber=[string]$serial;fileId=$fileId}|ConvertTo-Json -Compress))",
  "} finally { $stream.Dispose() }",
].join("; ");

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
  readonly rateLimit?: {
    readonly windowMs?: number;
    readonly maxRequests?: number;
    readonly invalidMaxAttempts?: number;
    readonly maxKeys?: number;
  };
}

interface ControlBody {
  readonly v: 1;
  readonly keyId: string;
  readonly connectionId: string;
  readonly role: "gateway" | "mobile";
  readonly routeId: string;
  readonly credentialSha256: string;
  readonly remoteAddress: string | null;
}

export function canonicalRelayControlBody(input: ControlBody): string {
  return JSON.stringify({
    v: 1,
    keyId: input.keyId,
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
      raw = decodeRelayControlSecret(readRelayControlSecretFile(file));
    } catch {
      throw new Error("SOVREL_RELAY_CONTROL_SECRET_FILE is unreadable or has unsafe permissions");
    }
  }
  if (raw === null) return null;
  const secret = Buffer.from(raw, "utf8");
  if (secret.byteLength < 32 || secret.byteLength > 4096) {
    throw new Error("Relay control shared secret must contain 32 to 4096 bytes");
  }
  return secret;
}

export interface ControlSecretFileMetadata {
  readonly platform: NodeJS.Platform;
  readonly isSymbolicLink: boolean;
  readonly isFile: boolean;
  readonly size: number;
  readonly mode: number;
  readonly uid: number;
  readonly expectedUid: number | null;
}

export function validateControlSecretFileMetadata(input: ControlSecretFileMetadata): boolean {
  if (
    input.isSymbolicLink ||
    !input.isFile ||
    input.size < 32 ||
    input.size > 4_097
  ) {
    return false;
  }
  if (input.platform === "win32") return true;
  return (
    input.expectedUid !== null &&
    input.uid === input.expectedUid &&
    (input.mode & 0o7777) === 0o600
  );
}

export function validateWindowsControlSecretAclSddl(
  sddl: string,
  currentUserSid: string,
): boolean {
  if (!/^S-1-[0-9-]+$/u.test(currentUserSid)) return false;
  const ownerMatch = /^O:(S-1-[0-9-]+|[A-Z]{2})/u.exec(sddl);
  if (!ownerMatch) return false;
  const allowedSids = new Set([
    currentUserSid,
    "S-1-5-18",
    "S-1-5-32-544",
  ]);
  const owner = normalizeWindowsSid(ownerMatch[1]!, currentUserSid);
  if (!allowedSids.has(owner)) return false;
  const dacl = /D:([^()]*)((?:\([^()]*\))*)/u.exec(sddl);
  if (!dacl || !dacl[1]!.includes("P")) return false;
  const aces = [...dacl[2]!.matchAll(/\(([^()]*)\)/gu)];
  if (aces.length === 0) return false;
  let grantsCurrentUser = false;
  for (const aceMatch of aces) {
    const fields = aceMatch[1]!.split(";");
    if (fields.length !== 6 || (fields[0] !== "A" && fields[0] !== "OA")) return false;
    const trustee = normalizeWindowsSid(fields[5]!, currentUserSid);
    if (!allowedSids.has(trustee)) return false;
    if (trustee === currentUserSid) grantsCurrentUser = true;
  }
  return grantsCurrentUser;
}

function normalizeWindowsSid(value: string, currentUserSid: string): string {
  if (value === "SY") return "S-1-5-18";
  if (value === "BA") return "S-1-5-32-544";
  if (value === "LA" && currentUserSid.endsWith("-500")) return currentUserSid;
  return value;
}

function readRelayControlSecretFile(filePath: string): Buffer {
  if (lstatSync(filePath).isSymbolicLink()) throw new Error("secret file is a symlink");
  const noFollow =
    (constants as unknown as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  const fd = openSync(filePath, constants.O_RDONLY | noFollow);
  try {
    const info = fstatSync(fd);
    const identity = fstatSync(fd, { bigint: true });
    if (
      !validateControlSecretFileMetadata({
        platform: process.platform,
        isSymbolicLink: false,
        isFile: info.isFile(),
        size: info.size,
        mode: info.mode,
        uid: info.uid,
        expectedUid: process.getuid?.() ?? null,
      })
    ) {
      throw new Error("secret file metadata is unsafe");
    }
    if (
      process.platform === "win32" &&
      !windowsFileAclIsProtectedForHandle(filePath, {
        dev: identity.dev,
        ino: identity.ino,
      })
    ) {
      throw new Error("Windows secret file ACL is not protected");
    }
    const buffer = readFileSync(fd);
    const finalIdentity = fstatSync(fd, { bigint: true });
    if (
      finalIdentity.dev !== identity.dev ||
      finalIdentity.ino !== identity.ino ||
      finalIdentity.size !== identity.size ||
      buffer.byteLength !== Number(identity.size)
    ) {
      throw new Error("secret file changed while being read");
    }
    return buffer;
  } finally {
    closeSync(fd);
  }
}

function readWindowsFileAcl(
  filePath: string,
): {
  readonly sddl: string;
  readonly userSid: string;
  readonly volumeSerialNumber: string;
  readonly fileId: string;
} | null {
  try {
    const output = execFileSync(
      "pwsh",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_ACL_SCRIPT],
      {
        env: { ...process.env, SOVREL_PROTECTED_FILE_PATH: filePath },
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true,
      },
    );
    const parsed = JSON.parse(output) as Record<string, unknown>;
    if (
      typeof parsed.sddl !== "string" ||
      typeof parsed.userSid !== "string" ||
      typeof parsed.volumeSerialNumber !== "string" ||
      typeof parsed.fileId !== "string" ||
      !/^[0-9]+$/u.test(parsed.volumeSerialNumber) ||
      !/^[0-9]+$/u.test(parsed.fileId)
    ) {
      return null;
    }
    return {
      sddl: parsed.sddl,
      userSid: parsed.userSid,
      volumeSerialNumber: parsed.volumeSerialNumber,
      fileId: parsed.fileId,
    };
  } catch {
    return null;
  }
}

function windowsFileAclIsProtectedForHandle(
  filePath: string,
  identity: { readonly dev: bigint; readonly ino: bigint },
): boolean {
  const evidence = readWindowsFileAcl(filePath);
  if (evidence === null) return false;
  try {
    return (
      BigInt(evidence.volumeSerialNumber) === identity.dev &&
      BigInt(evidence.fileId) === identity.ino &&
      validateWindowsControlSecretAclSddl(evidence.sddl, evidence.userSid)
    );
  } catch {
    return false;
  }
}

function decodeRelayControlSecret(buffer: Buffer): string {
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(buffer).replace(/[\r\n]+$/u, "");
  if (/[\u0000-\u001f\u007f]/u.test(raw)) throw new Error("secret contains control characters");
  const secret = Buffer.from(raw, "utf8");
  if (secret.byteLength < 32 || secret.byteLength > 4_096) {
    throw new Error("secret length is invalid");
  }
  return raw;
}

export function createMobileRelayControlRouter(
  options: MobileRelayControlRouterOptions,
): express.Router {
  if (options.secret && (options.secret.byteLength < 32 || options.secret.byteLength > 4096)) {
    throw new RangeError("Relay control shared secret must contain 32 to 4096 bytes");
  }
  const now = options.now ?? Date.now;
  const rateLimit = {
    windowMs: options.rateLimit?.windowMs ?? DEFAULT_RATE_LIMIT.windowMs,
    maxRequests: options.rateLimit?.maxRequests ?? DEFAULT_RATE_LIMIT.maxRequests,
    invalidMaxAttempts:
      options.rateLimit?.invalidMaxAttempts ?? DEFAULT_RATE_LIMIT.invalidMaxAttempts,
    maxKeys: options.rateLimit?.maxKeys ?? DEFAULT_RATE_LIMIT.maxKeys,
  };
  if (
    !Number.isSafeInteger(rateLimit.windowMs) ||
    rateLimit.windowMs <= 0 ||
    !Number.isSafeInteger(rateLimit.maxRequests) ||
    rateLimit.maxRequests <= 0 ||
    !Number.isSafeInteger(rateLimit.invalidMaxAttempts) ||
    rateLimit.invalidMaxAttempts <= 0 ||
    !Number.isSafeInteger(rateLimit.maxKeys) ||
    rateLimit.maxKeys <= 0
  ) {
    throw new RangeError("Relay control rate limit is invalid");
  }
  // Bounded process-local replay cache: lost on restart and not shared across replicas.
  const seenNonces = new Map<string, number>();
  const identityBuckets = new Map<string, RateBucket>();
  const invalidBuckets = new Map<string, RateBucket>();
  const router = express.Router();

  router.use(express.json({
    limit: MAX_CONTROL_BODY_BYTES,
    strict: true,
    type: "application/json",
  }));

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
      rejectInvalid(req, res, 401, "relay_control_unauthorized");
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
      rejectInvalid(req, res, 401, "relay_control_unauthorized");
      return;
    }
    pruneNonces(seenNonces, current);
    if (seenNonces.has(nonce)) {
      rejectInvalid(req, res, 403, "relay_control_replay");
      return;
    }
    const identityQuota = consumeBucket(
      identityBuckets,
      body.keyId,
      rateLimit.maxRequests,
      current,
      rateLimit,
    );
    if (!identityQuota.allowed) {
      res.setHeader("Retry-After", String(identityQuota.retryAfterSeconds));
      res.status(429).json({ allowed: false, error: "relay_control_rate_limited" });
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

  router.use((
    error: unknown,
    req: Request,
    res: Response,
    next: NextFunction,
  ) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const status = readErrorStatus(error);
    if (status === 413) {
      rejectInvalid(req, res, 413, "relay_control_payload_too_large");
      return;
    }
    if (status === 400 || status === 415) {
      rejectInvalid(req, res, 400, "relay_control_invalid_json");
      return;
    }
    next(error);
  });

  return router;

  function rejectInvalid(
    req: Request,
    res: Response,
    status: number,
    error: string,
  ): void {
    const current = now();
    const quota = consumeBucket(
      invalidBuckets,
      req.socket.remoteAddress ?? "unknown",
      rateLimit.invalidMaxAttempts,
      current,
      rateLimit,
    );
    if (!quota.allowed) {
      res.setHeader("Retry-After", String(quota.retryAfterSeconds));
      res.status(429).json({
        allowed: false,
        error: "relay_control_abuse_rate_limited",
      });
      return;
    }
    res.status(status).json({ allowed: false, error });
  }
}

interface RateBucket {
  readonly windowStartedAt: number;
  count: number;
}

function consumeBucket(
  buckets: Map<string, RateBucket>,
  key: string,
  limit: number,
  current: number,
  options: { readonly windowMs: number; readonly maxKeys: number },
): { readonly allowed: boolean; readonly retryAfterSeconds: number } {
  let bucket = buckets.get(key);
  if (!bucket || current - bucket.windowStartedAt >= options.windowMs) {
    bucket = { windowStartedAt: current, count: 0 };
    buckets.delete(key);
    buckets.set(key, bucket);
  }
  if (bucket.count >= limit) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(
        1,
        Math.ceil((bucket.windowStartedAt + options.windowMs - current) / 1000),
      ),
    };
  }
  bucket.count += 1;
  while (buckets.size > options.maxKeys) {
    const oldest = buckets.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    buckets.delete(oldest);
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

function readErrorStatus(error: unknown): number | null {
  if (typeof error !== "object" || error === null || !("status" in error)) return null;
  const status = (error as { readonly status?: unknown }).status;
  return typeof status === "number" ? status : null;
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
    keys.length !== 7 ||
    record.v !== 1 ||
    typeof record.keyId !== "string" ||
    !KEY_ID.test(record.keyId) ||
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
    keyId: record.keyId,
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
