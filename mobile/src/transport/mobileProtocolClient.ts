import {
  BINARY_TRANSFER_FRAME_HEADER_BYTES,
  decodeBinaryTransferFrame,
} from '@sovrel/mobile-contracts';
import {
  isOpaqueUserScope,
  ProtocolAdapterError,
  type MobileProtocolCapability,
  type MobileProtocolLimits,
  type MobileProtocolClient,
  type MobileProtocolClientFactory,
  type MobileProtocolMethodDescriptor,
  type MobileProtocolStreamOpenInput,
  type MobileProtocolSubscription,
  type PlaintextFrameTransport,
} from './e2eeContracts';
import { ProtocolStreamRegistry } from './protocolStreamRuntime';

const PROTOCOL_VERSION = 1;
const MAX_CONTROL_BYTES = 64 * 1024;
const MAX_PROTOCOL_PAGES = 32;
const MAX_PROTOCOL_CAPABILITIES = 256;
const MAX_PROTOCOL_METHODS = 128;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NAMESPACED_NAME = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const LIMIT_NAMES = [
  'maxControlBytes',
  'maxSnapshotPageBytes',
  'maxBinaryFrameBytes',
  'maxInFlightRequests',
  'maxSubscriptions',
  'maxUnackedEvents',
  'maxReplayEvents',
  'maxReplayBytes',
] as const;
const HARD_LIMITS: Readonly<Record<(typeof LIMIT_NAMES)[number], number>> = Object.freeze({
  maxControlBytes: 64 * 1024,
  maxSnapshotPageBytes: 256 * 1024,
  maxBinaryFrameBytes: 512 * 1024,
  maxInFlightRequests: 32,
  maxSubscriptions: 16,
  maxUnackedEvents: 128,
  maxReplayEvents: 200,
  maxReplayBytes: 4 * 1024 * 1024,
});

interface ProtocolHandshakeResult {
  readonly protocolVersion: number;
  readonly connectionId: string;
  readonly connectionEpoch: string;
  readonly capabilitySetDigest: string;
  readonly limits: MobileProtocolLimits;
  readonly gatewayVersion: string;
  readonly features: readonly string[];
  readonly capabilities: readonly MobileProtocolCapability[];
  readonly userScope?: string;
}

function incompatible(): never {
  throw new ProtocolAdapterError('protocol_incompatible');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asProtocolAdapterError(error: unknown): ProtocolAdapterError {
  return error instanceof ProtocolAdapterError
    ? error
    : new ProtocolAdapterError('protocol_failed');
}

function boundedString(value: unknown, maximum: number, pattern?: RegExp): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maximum &&
    !/[\u0000-\u001f\u007f]/.test(value) &&
    (!pattern || pattern.test(value))
  );
}

function assertNoDuplicateKeys(text: string): void {
  let index = 0;
  const whitespace = (): void => {
    while (/\s/u.test(text[index] ?? '')) index += 1;
  };
  const string = (): string => {
    const start = index;
    if (text[index] !== '"') incompatible();
    index += 1;
    while (index < text.length) {
      const char = text[index]!;
      if (char === '"') {
        index += 1;
        try {
          return JSON.parse(text.slice(start, index)) as string;
        } catch {
          return incompatible();
        }
      }
      if (char === '\\') {
        index += 2;
      } else {
        if (char.charCodeAt(0) < 0x20) incompatible();
        index += 1;
      }
    }
    return incompatible();
  };
  const value = (depth: number): void => {
    if (depth > 32) incompatible();
    whitespace();
    if (text[index] === '{') {
      index += 1;
      whitespace();
      const keys = new Set<string>();
      if (text[index] === '}') {
        index += 1;
        return;
      }
      while (index < text.length) {
        whitespace();
        const key = string();
        if (keys.has(key)) incompatible();
        keys.add(key);
        whitespace();
        if (text[index] !== ':') incompatible();
        index += 1;
        value(depth + 1);
        whitespace();
        if (text[index] === '}') {
          index += 1;
          return;
        }
        if (text[index] !== ',') incompatible();
        index += 1;
      }
      incompatible();
    }
    if (text[index] === '[') {
      index += 1;
      whitespace();
      if (text[index] === ']') {
        index += 1;
        return;
      }
      while (index < text.length) {
        value(depth + 1);
        whitespace();
        if (text[index] === ']') {
          index += 1;
          return;
        }
        if (text[index] !== ',') incompatible();
        index += 1;
      }
      incompatible();
    }
    if (text[index] === '"') {
      string();
      return;
    }
    const match = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/u.exec(
      text.slice(index),
    );
    if (!match) incompatible();
    index += match[0].length;
  };
  value(0);
  whitespace();
  if (index !== text.length) incompatible();
}

function parseProtocolJson(payload: Uint8Array): Record<string, unknown> {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(payload);
  } catch {
    return incompatible();
  }
  if (text.length === 0 || text.length > MAX_CONTROL_BYTES) incompatible();
  assertNoDuplicateKeys(text);
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isRecord(parsed)) incompatible();
    return parsed;
  } catch {
    return incompatible();
  }
}

function encodeFrame(value: unknown): Uint8Array {
  const payload = new TextEncoder().encode(JSON.stringify(value));
  if (payload.byteLength > MAX_CONTROL_BYTES) incompatible();
  const output = new Uint8Array(payload.byteLength + 4);
  output[0] = (payload.byteLength >>> 24) & 0xff;
  output[1] = (payload.byteLength >>> 16) & 0xff;
  output[2] = (payload.byteLength >>> 8) & 0xff;
  output[3] = payload.byteLength & 0xff;
  output.set(payload, 4);
  return output;
}

class LengthPrefixedDecoder {
  #buffer = new Uint8Array(0);

  push(chunk: Uint8Array): Uint8Array[] {
    if (chunk.byteLength > MAX_CONTROL_BYTES + 4) incompatible();
    const next = new Uint8Array(this.#buffer.byteLength + chunk.byteLength);
    next.set(this.#buffer);
    next.set(chunk, this.#buffer.byteLength);
    this.#buffer = next;
    const output: Uint8Array[] = [];
    while (this.#buffer.byteLength >= 4) {
      const length =
        this.#buffer[0]! * 0x1000000 +
        ((this.#buffer[1]! << 16) >>> 0) +
        (this.#buffer[2]! << 8) +
        this.#buffer[3]!;
      if (length <= 0 || length > MAX_CONTROL_BYTES) incompatible();
      if (this.#buffer.byteLength < length + 4) break;
      output.push(this.#buffer.slice(4, length + 4));
      this.#buffer = this.#buffer.slice(length + 4);
    }
    return output;
  }
}

function uuid(): string {
  const cryptoImpl = (globalThis as unknown as {
    crypto?: {
      randomUUID?: () => string;
      getRandomValues?: (target: Uint8Array) => Uint8Array;
    };
  }).crypto;
  if (cryptoImpl?.randomUUID) return cryptoImpl.randomUUID();
  if (!cryptoImpl?.getRandomValues) {
    throw new ProtocolAdapterError('protocol_failed');
  }
  const bytes = cryptoImpl.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function validateWelcome(value: Record<string, unknown>, helloId: string): Record<string, unknown> {
  if (
    value.v !== 1 ||
    value.type !== 'welcome' ||
    value.replyTo !== helloId ||
    value.protocolVersion !== 1 ||
    !boundedString(value.connectionId, 128, UUID) ||
    !boundedString(value.connectionEpoch, 128) ||
    !boundedString(value.gatewayVersion, 64) ||
    !Array.isArray(value.protocolFeatures) ||
    value.protocolFeatures.length > 64 ||
    value.protocolFeatures.some((entry) => !boundedString(entry, 128)) ||
    !boundedString(value.capabilitySetDigest, 64, SHA256_HEX) ||
    !isRecord(value.limits)
  ) {
    incompatible();
  }
  const limits = value.limits;
  if (
    !isRecord(limits) ||
    Object.keys(limits).length !== LIMIT_NAMES.length ||
    LIMIT_NAMES.some((name) => {
      const limit = limits[name];
      return (
        typeof limit !== 'number' ||
        !Number.isSafeInteger(limit) ||
        limit <= 0 ||
        limit > HARD_LIMITS[name]
      );
    })
  ) {
    incompatible();
  }
  return value;
}

function validateResponseEnvelope(
  value: Record<string, unknown>,
  expectedReplyTo: string,
): Record<string, unknown> {
  if (value.v !== 1 || value.type !== 'response' || value.replyTo !== expectedReplyTo) {
    incompatible();
  }
  if (value.ok === false) {
    const error = value.error;
    const code = isRecord(error) && typeof error.code === 'string' ? error.code : null;
    const details = isRecord(error)
      ? {
          protocolCode: code ?? undefined,
          messageKey:
            typeof error.messageKey === 'string' && error.messageKey.length <= 160
              ? error.messageKey
              : undefined,
          operationId:
            typeof error.operationId === 'string' && error.operationId.length <= 64
              ? error.operationId
              : undefined,
          safeToRetrySameOperation:
            typeof error.safeToRetrySameOperation === 'boolean'
              ? error.safeToRetrySameOperation
              : undefined,
          retryAfterMs:
            typeof error.retryAfterMs === 'number' &&
            Number.isSafeInteger(error.retryAfterMs) &&
            error.retryAfterMs >= 0
              ? error.retryAfterMs
              : undefined,
        }
      : undefined;
    if (code === 'protocol_unsupported') {
      throw new ProtocolAdapterError('protocol_incompatible', details);
    }
    if (code === 'authorization_revoked') {
      throw new ProtocolAdapterError('authorization_revoked', details);
    }
    if (
      code === 'protocol_auth_rejected' ||
      code === 'unauthenticated' ||
      code === 'unauthorized'
    ) {
      throw new ProtocolAdapterError('protocol_auth_rejected', details);
    }
    throw new ProtocolAdapterError('protocol_failed', details);
  }
  if (value.ok !== true || !('result' in value)) incompatible();
  return value;
}

function pageCapabilities(
  result: unknown,
  expectedDigest: string,
  seen: Set<string>,
  output: ProtocolHandshakeResult['capabilities'][number][],
): string | undefined {
  if (!isRecord(result) || !Array.isArray(result.capabilities)) incompatible();
  if (result.capabilitySetDigest !== expectedDigest) incompatible();
  if (result.capabilities.length > 32) incompatible();
  for (const raw of result.capabilities) {
    if (
      !isRecord(raw) ||
      !boundedString(raw.id, 120, NAMESPACED_NAME) ||
      seen.has(raw.id) ||
      typeof raw.revision !== 'number' ||
      !Number.isSafeInteger(raw.revision) ||
      raw.revision <= 0 ||
      !['supported', 'unsupported', 'unknown'].includes(String(raw.support)) ||
      !Array.isArray(raw.methods) ||
      raw.methods.length > MAX_PROTOCOL_METHODS
    ) {
      incompatible();
    }
    const methods: MobileProtocolMethodDescriptor[] = [];
    for (const method of raw.methods) {
      if (
        !isRecord(method) ||
        !boundedString(method.name, 128, NAMESPACED_NAME) ||
        typeof method.revision !== 'number' ||
        !Number.isSafeInteger(method.revision) ||
        method.revision <= 0 ||
        !['read', 'stream', 'operation'].includes(String(method.safety))
      ) {
        incompatible();
      }
      methods.push(Object.freeze({
        name: method.name,
        revision: method.revision,
        safety: method.safety as MobileProtocolMethodDescriptor['safety'],
      }));
    }
    seen.add(raw.id);
    output.push(Object.freeze({
      id: raw.id,
      revision: raw.revision,
      support: raw.support as 'supported' | 'unsupported' | 'unknown',
      methods: Object.freeze(methods),
    }));
    if (seen.size > MAX_PROTOCOL_CAPABILITIES) incompatible();
  }
  if (result.nextPageToken === undefined) return undefined;
  if (!boundedString(result.nextPageToken, 512)) incompatible();
  return result.nextPageToken;
}

export interface MobileProtocolClientFactoryOptions {
  readonly appVersion?: string;
}

export function createMobileProtocolClientFactory(
  options: MobileProtocolClientFactoryOptions = {},
): MobileProtocolClientFactory {
  return {
    create(input) {
      const decoder = new LengthPrefixedDecoder();
      const pending = new Map<
        string,
        {
          resolve(value: unknown): void;
          reject(error: Error): void;
          onResult?: (value: unknown) => void;
        }
      >();
      let welcome: {
        helloId: string;
        resolve(value: Record<string, unknown>): void;
        reject(error: Error): void;
      } | null = null;
      let closed = false;
      let handshakeStarted = false;
      let ready = false;
      let closedError: ProtocolAdapterError | null = null;
      let supportedMethods = new Map<string, MobileProtocolMethodDescriptor>();
      let streamRegistry: ProtocolStreamRegistry | null = null;
      let negotiatedLimits: MobileProtocolLimits | null = null;

      const fail = (error: Error): void => {
        if (closed) return;
        const fatal = asProtocolAdapterError(error);
        closed = true;
        closedError = fatal;
        ready = false;
        negotiatedLimits = null;
        supportedMethods = new Map();
        welcome?.reject(fatal);
        welcome = null;
        for (const entry of pending.values()) entry.reject(fatal);
        pending.clear();
        streamRegistry?.fail(fatal);
        streamRegistry = null;
        try {
          input.onFailure?.(fatal);
        } catch {
          // A connection listener cannot keep a failed transport alive.
        }
      };
      const ensureOpen = (): void => {
        if (closed) {
          throw closedError ?? new ProtocolAdapterError('protocol_connection_lost');
        }
      };
      const stopFrame = input.transport.onFrame((payload) => {
        if (closed) return;
        try {
          if (
            payload.byteLength >= BINARY_TRANSFER_FRAME_HEADER_BYTES &&
            payload[0] === 1 &&
            (payload[1] === 1 || payload[1] === 2)
          ) {
            incompatible();
          }
          const messages = decoder.push(payload);
          for (const message of messages) {
            const parsed = parseProtocolJson(message);
            if (parsed.type === 'welcome') {
              if (!welcome) incompatible();
              const current = welcome;
              const validated = validateWelcome(parsed, current.helloId);
              welcome = null;
              current.resolve(validated);
              continue;
            }
            if (parsed.type === 'terminal') {
              if (
                Object.keys(parsed).sort().join(',') !==
                  'closeCode,messageKey,reason,safeToRetrySameOperation,type,v' ||
                parsed.v !== 1 ||
                parsed.reason !== 'authorization_revoked' ||
                parsed.closeCode !== 4012 ||
                parsed.messageKey !== 'mobile.error.authorization_revoked' ||
                parsed.safeToRetrySameOperation !== false
              ) {
                incompatible();
              }
              fail(new ProtocolAdapterError('authorization_revoked', {
                protocolCode: 'authorization_revoked',
                messageKey: 'mobile.error.authorization_revoked',
                safeToRetrySameOperation: false,
              }));
              return;
            }
            if (parsed.type === 'stream') {
              if (!streamRegistry || !streamRegistry.accept(parsed)) incompatible();
              continue;
            }
            if (parsed.type !== 'response' || typeof parsed.replyTo !== 'string') {
              incompatible();
            }
            const request = pending.get(parsed.replyTo);
            if (!request) incompatible();
            const envelope = validateResponseEnvelope(parsed, parsed.replyTo);
            if (request.onResult) {
              try {
                request.onResult(envelope.result);
              } catch (error) {
                fail(asProtocolAdapterError(error));
                return;
              }
              if (closed) return;
            }
            pending.delete(parsed.replyTo);
            request.resolve(envelope.result);
          }
        } catch (error) {
          fail(asProtocolAdapterError(error));
        }
      });
      const stopClose = input.transport.onClose(() => {
        fail(new ProtocolAdapterError('protocol_connection_lost'));
      });
      const sendRequest = (
        method: string,
        params: Record<string, unknown>,
        operationId?: string,
        onResult?: (value: unknown) => void,
      ): Promise<unknown> => {
        if (closed) return Promise.reject(new ProtocolAdapterError('protocol_connection_lost'));
        const requestId = uuid();
        const response = new Promise<unknown>((resolve, reject) => {
          pending.set(requestId, { resolve, reject, ...(onResult ? { onResult } : {}) });
        });
        const message: Record<string, unknown> = {
          v: 1,
          type: 'request',
          requestId,
          method,
          params,
        };
        if (operationId !== undefined) message.operationId = operationId;
        void input.transport
          .send(encodeFrame(message))
          .catch((error: unknown) => {
            fail(
              error instanceof ProtocolAdapterError
                ? error
                : new ProtocolAdapterError('protocol_connection_lost'),
            );
          });
        return response;
      };
      streamRegistry = new ProtocolStreamRegistry({
        sendAck: async (subscriptionId, cursor) => {
          if (closed || !ready) {
            throw new ProtocolAdapterError('protocol_connection_lost');
          }
          try {
            await input.transport.send(encodeFrame({
              v: 1,
              type: 'stream.ack',
              subscriptionId,
              cursor,
            }));
          } catch {
            const error = new ProtocolAdapterError('protocol_connection_lost');
            fail(error);
            throw error;
          }
        },
        cancel: async (subscriptionId) => {
          if (closed || !ready) return;
          await sendRequest('protocol.cancel', { subscriptionId });
        },
        failConnection: (error) => fail(error),
      });
      const client: MobileProtocolClient = {
        async handshake(): Promise<ProtocolHandshakeResult> {
          if (handshakeStarted || closed) {
            throw new ProtocolAdapterError('protocol_incompatible');
          }
          handshakeStarted = true;
          const helloId = uuid();
          const welcomePromise = new Promise<Record<string, unknown>>((resolve, reject) => {
            welcome = { helloId, resolve, reject };
          });
          await input.transport.send(encodeFrame({
            v: 1,
            type: 'hello',
            clientRequestId: helloId,
            protocolVersions: [PROTOCOL_VERSION],
            client: {
              platform: input.platform ?? 'android',
              appVersion: input.appVersion ?? options.appVersion ?? '0.1.0',
            },
          })).catch(() => {
            fail(new ProtocolAdapterError('protocol_connection_lost'));
          });
          const accepted = await welcomePromise;
          ensureOpen();
          const digest = accepted.capabilitySetDigest as string;
          const capabilities: ProtocolHandshakeResult['capabilities'][number][] = [];
          const seen = new Set<string>();
          let pageToken: string | undefined;
          for (let page = 0; page < MAX_PROTOCOL_PAGES; page += 1) {
            const result = await sendRequest(
              'capability.list',
              pageToken === undefined ? { pageSize: 32 } : { pageSize: 32, pageToken },
            );
            ensureOpen();
            pageToken = pageCapabilities(result, digest, seen, capabilities);
            if (pageToken === undefined) break;
            if (page === MAX_PROTOCOL_PAGES - 1) incompatible();
          }
          ensureOpen();
          supportedMethods = new Map(
            capabilities
              .filter((capability) => capability.support === 'supported')
              .flatMap((capability) => capability.methods)
              .map((method) => [method.name, method] as const),
          );
          negotiatedLimits = Object.freeze({
            ...(accepted.limits as unknown as MobileProtocolLimits),
          });
          const userScope = parseWelcomeUserScope(accepted.extensions);
          ready = true;
          return Object.freeze({
            protocolVersion: PROTOCOL_VERSION,
            connectionId: accepted.connectionId as string,
            connectionEpoch: accepted.connectionEpoch as string,
            capabilitySetDigest: digest,
            limits: Object.freeze({
              ...(accepted.limits as unknown as MobileProtocolLimits),
            }),
            gatewayVersion: accepted.gatewayVersion as string,
            features: Object.freeze([...(accepted.protocolFeatures as string[])]),
            capabilities: Object.freeze(capabilities.map((capability) => Object.freeze(capability))),
            ...(userScope === undefined ? {} : { userScope }),
          });
        },
        async request(method, params, requestOptions) {
          if (!ready) throw new ProtocolAdapterError('protocol_incompatible');
          if (
            typeof method !== 'string' ||
            !NAMESPACED_NAME.test(method) ||
            !isRecord(params) ||
            (requestOptions?.operationId !== undefined &&
              !boundedString(requestOptions.operationId, 36, UUID))
          ) {
            throw new ProtocolAdapterError('protocol_failed');
          }
          const descriptor = supportedMethods.get(method);
          if (!descriptor || descriptor.safety === 'stream') {
            throw new ProtocolAdapterError('protocol_incompatible', {
              protocolCode: descriptor ? 'method_is_stream' : 'unsupported_capability',
            });
          }
          if (descriptor.safety === 'operation' && requestOptions?.operationId === undefined) {
            throw new ProtocolAdapterError('protocol_failed', {
              protocolCode: 'invalid_params',
              safeToRetrySameOperation: true,
            });
          }
          return sendRequest(method, { ...params }, requestOptions?.operationId);
        },
        async sendBinary(payload) {
          ensureOpen();
          if (!ready || !negotiatedLimits) {
            throw new ProtocolAdapterError('protocol_incompatible');
          }
          if (
            supportedMethods.get('attachments.upload.begin')?.safety !==
            'operation'
          ) {
            throw new ProtocolAdapterError('protocol_incompatible', {
              protocolCode: 'unsupported_capability',
            });
          }
          if (
            !(payload instanceof Uint8Array) ||
            payload.byteLength < BINARY_TRANSFER_FRAME_HEADER_BYTES ||
            payload.byteLength >
              BINARY_TRANSFER_FRAME_HEADER_BYTES +
                negotiatedLimits.maxBinaryFrameBytes
          ) {
            throw new ProtocolAdapterError('protocol_failed', {
              protocolCode: 'message_too_large',
              safeToRetrySameOperation: false,
            });
          }
          let frame: ReturnType<typeof decodeBinaryTransferFrame>;
          try {
            frame = decodeBinaryTransferFrame(payload, {
              maxPayloadBytes: negotiatedLimits.maxBinaryFrameBytes,
            });
          } catch {
            throw new ProtocolAdapterError('protocol_failed', {
              protocolCode: 'invalid_params',
              safeToRetrySameOperation: false,
            });
          }
          if (frame.kind !== 'upload') {
            throw new ProtocolAdapterError('protocol_failed', {
              protocolCode: 'unsupported_capability',
              safeToRetrySameOperation: false,
            });
          }
          try {
            await input.transport.send(payload);
          } catch {
            const error = new ProtocolAdapterError('protocol_connection_lost');
            fail(error);
            throw error;
          }
        },
        async openStream(streamInput: MobileProtocolStreamOpenInput): Promise<MobileProtocolSubscription> {
          if (!ready || !streamRegistry) {
            throw new ProtocolAdapterError('protocol_incompatible');
          }
          if (
            typeof streamInput.method !== 'string' ||
            !NAMESPACED_NAME.test(streamInput.method) ||
            !isRecord(streamInput.params) ||
            typeof streamInput.params.topic !== 'string' ||
            !boundedString(streamInput.params.topic, 160)
          ) {
            throw new ProtocolAdapterError('protocol_failed', {
              protocolCode: 'invalid_params',
              safeToRetrySameOperation: true,
            });
          }
          const descriptor = supportedMethods.get(streamInput.method);
          if (!descriptor || descriptor.safety !== 'stream') {
            throw new ProtocolAdapterError('protocol_incompatible', {
              protocolCode: descriptor ? 'method_not_stream' : 'unsupported_capability',
            });
          }
          const holder: { current: MobileProtocolSubscription | null } = { current: null };
          const topic = streamInput.params.topic;
          await sendRequest(
            streamInput.method,
            { ...streamInput.params },
            undefined,
            (result) => {
              holder.current = streamRegistry!.register(result, topic, streamInput);
            },
          );
          if (!holder.current) {
            throw new ProtocolAdapterError('protocol_failed');
          }
          const registered: MobileProtocolSubscription = holder.current;
          queueMicrotask(() => {
            queueMicrotask(() => streamRegistry?.activate(registered.subscriptionId));
          });
          return registered;
        },
        async close(reason?: string) {
          if (closed) return;
          const stopped =
            reason === 'authorization_revoked'
              ? new ProtocolAdapterError('authorization_revoked', {
                  protocolCode: 'authorization_revoked',
                  safeToRetrySameOperation: false,
                })
              : new ProtocolAdapterError('protocol_connection_lost');
          closed = true;
          closedError = stopped;
          ready = false;
          negotiatedLimits = null;
          supportedMethods = new Map();
          stopFrame();
          stopClose();
          welcome?.reject(stopped);
          welcome = null;
          for (const entry of pending.values()) {
            entry.reject(stopped);
          }
          pending.clear();
          streamRegistry?.fail(stopped);
          streamRegistry = null;
          await input.transport.close('client_close').catch(() => {});
        },
      };
      return client;
    },
  };
}

export const createDefaultMobileProtocolClientFactory =
  createMobileProtocolClientFactory;

function parseWelcomeUserScope(extensions: unknown): string | undefined {
  if (extensions === undefined) return undefined;
  if (!isRecord(extensions)) incompatible();
  const cache = extensions['sovrel.cache'];
  if (cache === undefined) return undefined;
  if (
    !isRecord(cache) ||
    Object.keys(cache).length !== 2 ||
    cache.v !== 1 ||
    !isOpaqueUserScope(cache.userScope)
  ) {
    return undefined;
  }
  return cache.userScope;
}
