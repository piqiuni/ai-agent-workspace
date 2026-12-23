import type { SshAuthorizedKeyProofPayload } from './nativeContracts';
import type {
  SshAuthorizedKeyInstallRequest,
  SshAuthorizedKeyRemovalRequest,
  SshAuthorizedKeyUploader,
} from './routeCredentials';

const SHA256 = /^[0-9a-f]{64}$/;
const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 64 * 1024;

export interface GatewaySshAuthorizedKeyUploaderOptions {
  readonly gatewayHttpOrigin?: string;
  readonly gatewayHttpPort?: number;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly randomBytes?: (length: number) => Uint8Array;
  readonly signDeviceMutation?: (
    input: Readonly<SshAuthorizedKeyProofPayload>,
  ) => Promise<string>;
  readonly timeoutMs?: number;
}

function provisioningFailure(): Error {
  return new Error('ssh_key_provisioning_failed');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function loopbackHostname(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

export function normalizeGatewayHttpOrigin(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 300 || value.trim() !== value) {
    throw new RangeError('gateway_http_origin_invalid');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new RangeError('gateway_http_origin_invalid');
  }
  if (
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && loopbackHostname(url.hostname))) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== '/' && url.pathname !== '')
  ) {
    throw new RangeError('gateway_http_origin_invalid');
  }
  return url.origin;
}

function defaultRandomBytes(length: number): Uint8Array {
  const cryptoImpl = (globalThis as unknown as {
    crypto?: { getRandomValues?: (target: Uint8Array) => Uint8Array };
  }).crypto;
  if (!cryptoImpl?.getRandomValues) throw provisioningFailure();
  const bytes = new Uint8Array(length);
  cryptoImpl.getRandomValues(bytes);
  return bytes;
}

function base64url(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let output = '';
  let accumulator = 0;
  let bits = 0;
  for (const byte of bytes) {
    accumulator = (accumulator << 8) | byte;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      output += alphabet[(accumulator >> bits) & 0x3f];
    }
  }
  if (bits > 0) output += alphabet[(accumulator << (6 - bits)) & 0x3f];
  return output;
}

function originForRequest(
  configuredOrigin: string | undefined,
  gatewayHttpPort: number | undefined,
  route: { readonly host: string },
): string {
  if (configuredOrigin !== undefined) return configuredOrigin;
  const host =
    route.host.includes(':') && !route.host.startsWith('[')
      ? `[${route.host}]`
      : route.host;
  const port = gatewayHttpPort === undefined ? '' : `:${gatewayHttpPort}`;
  const normalized = normalizeGatewayHttpOrigin(`https://${host}${port}`);
  if (!normalized) throw provisioningFailure();
  return normalized;
}

function validBindingRequest(
  request: SshAuthorizedKeyInstallRequest | SshAuthorizedKeyRemovalRequest,
): void {
  if (
    !isRecord(request) ||
    typeof request.gatewayId !== 'string' ||
    typeof request.deviceId !== 'string' ||
    !SHA256.test(request.bootstrapDigest) ||
    !isRecord(request.route) ||
    request.route.kind !== 'ssh' ||
    typeof request.routeHandle !== 'string' ||
    typeof request.keyHandle !== 'string' ||
    typeof request.publicKey !== 'string'
  ) {
    throw provisioningFailure();
  }
}

export function createGatewaySshAuthorizedKeyUploader(
  options: GatewaySshAuthorizedKeyUploaderOptions = {},
): SshAuthorizedKeyUploader {
  const configuredOrigin = normalizeGatewayHttpOrigin(options.gatewayHttpOrigin);
  const fetcher =
    options.fetchImpl ??
    (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined);
  if (typeof fetcher !== 'function') throw provisioningFailure();
  const now = options.now ?? Date.now;
  const randomBytes = options.randomBytes ?? defaultRandomBytes;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new RangeError('ssh_key_provisioning_timeout_invalid');
  }

  const provision = async (
    request: SshAuthorizedKeyInstallRequest | SshAuthorizedKeyRemovalRequest,
    action: 'upsert' | 'remove',
    endpointAction: 'upsert' | 'remove' | 'cleanup' = action,
  ): Promise<void> => {
    validBindingRequest(request);
    const origin = originForRequest(configuredOrigin, options.gatewayHttpPort, request.route);
    let body: Record<string, unknown>;
    let channel: 'pairing' | 'device';
    if (request.authorization?.kind === 'pairing-enrollment') {
      if (!/^[A-Za-z0-9_-]{86}$/.test(request.authorization.mutationSignature)) {
        throw provisioningFailure();
      }
      channel = 'pairing';
      body = {
        gatewayId: request.gatewayId,
        deviceId: request.deviceId,
        bootstrapDigest: request.bootstrapDigest,
        route: request.route,
        routeHandle: request.routeHandle,
        keyHandle: request.keyHandle,
        publicKey: request.publicKey,
        bootstrap: request.authorization.bootstrap,
        devicePublicBundle: request.authorization.devicePublicBundle,
        requestedGrants: request.authorization.requestedGrants,
        nonce: request.authorization.nonce,
        issuedAt: request.authorization.issuedAt,
        signature: request.authorization.signature,
        mutationSignature: request.authorization.mutationSignature,
      };
    } else {
      if (typeof options.signDeviceMutation !== 'function') throw provisioningFailure();
      channel = 'device';
      const authorization =
        request.authorization?.kind === 'device'
          ? request.authorization
          : {
              kind: 'device' as const,
              action,
              nonce: base64url(randomBytes(32)),
              issuedAt: now(),
              signature: '',
            };
      if (authorization.action !== action) throw provisioningFailure();
      const payload: SshAuthorizedKeyProofPayload = {
        v: 1,
        type: 'mobile-ssh-authorized-key',
        action,
        gatewayId: request.gatewayId,
        deviceId: request.deviceId,
        bootstrapDigest: request.bootstrapDigest,
        route: request.route,
        routeHandle: request.routeHandle,
        keyHandle: request.keyHandle,
        publicKey: request.publicKey,
        issuedAt: authorization.issuedAt,
        nonce: authorization.nonce,
      };
      const signature =
        authorization.signature ||
        await options.signDeviceMutation(payload).catch(() => {
          throw provisioningFailure();
        });
      if (!/^[A-Za-z0-9_-]{86}$/.test(signature)) throw provisioningFailure();
      body = {
        gatewayId: payload.gatewayId,
        deviceId: payload.deviceId,
        bootstrapDigest: payload.bootstrapDigest,
        route: payload.route,
        routeHandle: payload.routeHandle,
        keyHandle: payload.keyHandle,
        publicKey: payload.publicKey,
        nonce: payload.nonce,
        issuedAt: payload.issuedAt,
        signature,
      };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetcher(
        `${origin}/api/mobile/ssh/authorized-keys/${channel}/${endpointAction}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          redirect: 'error',
          signal: controller.signal,
        },
      );
      const text = await response.text();
      if (text.length > MAX_RESPONSE_BYTES) throw provisioningFailure();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw provisioningFailure();
      }
      if (!response.ok || !isRecord(parsed) || parsed.ok !== true) {
        throw provisioningFailure();
      }
      if (action === 'upsert') {
        const result = parsed.result;
        if (
          !isRecord(result) ||
          typeof result.keyFingerprint !== 'string' ||
          !FINGERPRINT.test(result.keyFingerprint) ||
          (request.keyFingerprint !== undefined &&
            result.keyFingerprint !== request.keyFingerprint)
        ) {
          throw provisioningFailure();
        }
      }
    } catch {
      throw provisioningFailure();
    } finally {
      clearTimeout(timer);
    }
  };

  const uploader = ((request: SshAuthorizedKeyInstallRequest) =>
    provision(request, 'upsert')) as SshAuthorizedKeyUploader;
  Object.defineProperty(uploader, 'remove', {
    value: (request: SshAuthorizedKeyRemovalRequest) => provision(request, 'remove'),
    enumerable: true,
  });
  Object.defineProperty(uploader, 'cleanup', {
    value: (request: SshAuthorizedKeyRemovalRequest) => provision(request, 'remove', 'cleanup'),
    enumerable: true,
  });
  return Object.freeze(uploader);
}
