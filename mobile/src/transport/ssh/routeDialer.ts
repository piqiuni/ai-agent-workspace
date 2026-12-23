import type { SshRouteDescriptor } from '../../security/contracts';
import {
  SshDirectClientError,
  sshDirectClientError,
  type SshDirectChannel,
  type SshDirectDialer,
} from './contracts';
import { createSshDirectDialer, type SshDirectDialerOptions } from './dialer';

/**
 * Structural mirror of mobile/src/features/connect/routeDialer.ts. It is kept
 * local so this module also typechecks before #447's hook is merged.
 */
export interface SshRouteDialInput {
  readonly route: SshRouteDescriptor;
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly grantRevision: number;
  readonly signal: AbortSignal;
}

export interface SshRouteCloseEvent {
  readonly code: number;
  readonly reason: string;
}

export interface GatewayRouteChannel {
  send(frame: Uint8Array): Promise<void>;
  onFrame(listener: (frame: Uint8Array) => void): () => void;
  onClose(listener: (event: SshRouteCloseEvent) => void): () => void;
  close(code?: number, reason?: string): Promise<void>;
  invalidateAuthorization?(): Promise<void>;
}

export interface SshRouteDialer {
  dial(input: SshRouteDialInput): Promise<GatewayRouteChannel>;
}

let configuredDefaultFactory: (() => SshRouteDialer) | null = null;

export function configureDefaultSshRouteDialer(
  factory: (() => SshRouteDialer) | null,
): void {
  if (factory !== null && typeof factory !== 'function') {
    throw new TypeError('invalid_ssh_route_dialer_factory');
  }
  configuredDefaultFactory = factory;
}

export function createSshRouteDialer(options: SshDirectDialerOptions): SshRouteDialer {
  return createSshRouteDialerFromDialer(createSshDirectDialer(options));
}

export function createSshRouteDialerFromDialer(
  dialer: SshDirectDialer,
): SshRouteDialer {
  if (!dialer || typeof dialer.dial !== 'function') {
    throw new TypeError('invalid_ssh_route_dialer');
  }
  return Object.freeze({
    async dial(input: SshRouteDialInput): Promise<GatewayRouteChannel> {
      if (
        !input ||
        input.route?.kind !== 'ssh' ||
        typeof input.gatewayId !== 'string' ||
        input.gatewayId.length === 0 ||
        typeof input.deviceId !== 'string' ||
        input.deviceId.length === 0 ||
        !input.signal
      ) {
        throw sshDirectClientError('ssh_policy_invalid');
      }
      let channel: SshDirectChannel;
      try {
        channel = await dialer.dial({
          route: input.route,
          gatewayId: input.gatewayId,
          deviceId: input.deviceId,
          grantRevision: input.grantRevision,
          pairing: false,
          signal: input.signal,
        });
      } catch (error) {
        throw normalizeDialFailure(error);
      }
      return Object.freeze({
        send: (frame: Uint8Array) => channel.send(frame),
        onFrame: (listener: (frame: Uint8Array) => void) => channel.onFrame(listener),
        onClose: (listener: (event: SshRouteCloseEvent) => void) =>
          channel.onClose((event) => listener(normalizeCloseEvent(event))),
        close: (code?: number, reason?: string) => channel.close(code, reason),
        ...(channel.invalidateAuthorization
          ? { invalidateAuthorization: () => channel.invalidateAuthorization!() }
          : {}),
      });
    },
  });
}

/**
 * Returns an explicitly configured application dialer when present. The
 * production runtime binds a compatible native module directly when no
 * explicit dialer is configured, and otherwise leaves SSH routes unavailable
 * while Relay selection remains unchanged.
 */
export function createDefaultSshRouteDialer(): SshRouteDialer | undefined {
  return configuredDefaultFactory ? configuredDefaultFactory() : undefined;
}

function normalizeDialFailure(error: unknown): SshDirectClientError {
  if (error instanceof SshDirectClientError) {
    if (error.code === 'ssh_authorization_revoked' || error.code === 'ssh_session_revoked') {
      return new SshDirectClientError('ssh_authorization_revoked');
    }
    return error;
  }
  return sshDirectClientError('ssh_native_connect_failed');
}

function normalizeCloseEvent(event: SshRouteCloseEvent): SshRouteCloseEvent {
  if (
    event.code === 4012 ||
    /revok|authoriz/i.test(event.reason)
  ) {
    return Object.freeze({ code: 4012, reason: 'authorization_revoked' });
  }
  return Object.freeze({ code: event.code, reason: event.reason });
}
