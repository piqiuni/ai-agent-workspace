import {
  SshDirectClientError,
  sshDirectClientError,
  SshDirectNativeError,
  type SshDirectClientState,
  type SshDirectNativeAdapter,
  type SshDirectNativeByteStream,
  type SshDirectNativeTunnel,
  type SshDirectPolicy,
} from './contracts';
import {
  buildSshDirectNativeRequest,
  normalizeLocalSshGatewayUrl,
} from './nativeAdapter';

const DEVICE_ID_PATTERN =
  /^dev:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface SshDirectAuthorizationContext {
  readonly deviceId: string;
  readonly grantRevision: number;
  readonly pairing?: boolean;
}

export interface SshDirectAuthorizer {
  isAuthorized(context: Readonly<SshDirectAuthorizationContext>): Promise<boolean>;
}

export interface SshDirectConnection {
  readonly state: SshDirectClientState;
  readonly localGatewayUrl: string | null;
  openMobileProtocolStream?(): Promise<SshDirectNativeByteStream>;
  close(): Promise<void>;
  refreshAuthorization(): Promise<boolean>;
}

function validateAuthorizationContext(
  context: SshDirectAuthorizationContext,
): SshDirectAuthorizationContext {
  if (
    !context ||
    typeof context.deviceId !== 'string' ||
    !DEVICE_ID_PATTERN.test(context.deviceId) ||
    typeof context.grantRevision !== 'number' ||
    !Number.isSafeInteger(context.grantRevision) ||
    (context.pairing === true
      ? context.grantRevision !== 0
      : context.grantRevision < 1)
  ) {
    throw sshDirectClientError('ssh_authorization_context_invalid');
  }
  return {
    deviceId: context.deviceId,
    grantRevision: context.grantRevision,
    ...(context.pairing === true ? { pairing: true as const } : {}),
  };
}

/**
 * Owns one foreground SSH Direct tunnel. It performs exactly one native
 * connect attempt, rechecks the mobile grant after attach, validates the
 * local-only result, and never auto-reconnects or exposes a shell API.
 */
export class SshDirectClient {
  private state: SshDirectClientState = 'disconnected';
  private tunnel: SshDirectNativeTunnel | null = null;
  private connectTask: Promise<SshDirectConnection> | null = null;
  private localUrl: string | null = null;
  private revoked = false;
  private authorizationContext: SshDirectAuthorizationContext | null = null;

  constructor(
    private readonly adapter: SshDirectNativeAdapter,
    private readonly authorizer: SshDirectAuthorizer,
  ) {}

  getState(): SshDirectClientState {
    return this.state;
  }

  private async cleanupUnattachedTunnel(
    tunnel: SshDirectNativeTunnel,
    nextState: Exclude<SshDirectClientState, 'degraded'>,
  ): Promise<void> {
    try {
      await tunnel.close();
      this.state = nextState;
    } catch {
      // Keep the native handle so callers cannot retry while cleanup is unknown.
      this.tunnel = tunnel;
      this.state = 'degraded';
      throw sshDirectClientError('ssh_tunnel_close_failed');
    }
  }

  async connect(
    policy: SshDirectPolicy,
    routeHandle: string,
    credentialHandle: string,
    authorization: SshDirectAuthorizationContext,
  ): Promise<SshDirectConnection> {
    if (this.state === 'degraded') {
      throw sshDirectClientError('ssh_tunnel_close_failed');
    }
    if (this.revoked) throw sshDirectClientError('ssh_session_revoked');
    if (this.connectTask || this.state === 'connecting' || this.tunnel) {
      throw sshDirectClientError('ssh_session_already_active');
    }
    const task = this.connectInternal(
      policy,
      routeHandle,
      credentialHandle,
      authorization,
    );
    this.connectTask = task;
    try {
      return await task;
    } finally {
      if (this.connectTask === task) this.connectTask = null;
    }
  }

  private async connectInternal(
    policy: SshDirectPolicy,
    routeHandle: string,
    credentialHandle: string,
    authorization: SshDirectAuthorizationContext,
  ): Promise<SshDirectConnection> {
    const context = validateAuthorizationContext(authorization);
    const request = buildSshDirectNativeRequest(
      policy,
      credentialHandle,
      routeHandle,
      context.pairing ? 'pairing' : 'gateway',
    );
    const authorizedBeforeAttach = await this.isAuthorized(context);
    if (this.revoked) throw sshDirectClientError('ssh_session_revoked');
    if (!authorizedBeforeAttach) {
      this.state = 'blocked';
      throw sshDirectClientError('ssh_authorization_rejected');
    }

    this.state = 'connecting';
    let tunnel: SshDirectNativeTunnel;
    try {
      tunnel = await this.adapter.connectFixedForward(request);
    } catch (error) {
      this.state = 'blocked';
      if (error instanceof SshDirectNativeError) {
        throw sshDirectClientError(error.code);
      }
      throw sshDirectClientError('ssh_native_connect_failed');
    }

    if (this.revoked) {
      await this.cleanupUnattachedTunnel(tunnel, 'revoked');
      throw sshDirectClientError('ssh_authorization_revoked');
    }

    if (!(await this.isAuthorized(context))) {
      this.revoked = true;
      await this.cleanupUnattachedTunnel(tunnel, 'revoked');
      throw sshDirectClientError('ssh_authorization_revoked');
    }
    if (this.revoked) {
      await this.cleanupUnattachedTunnel(tunnel, 'revoked');
      throw sshDirectClientError('ssh_authorization_revoked');
    }

    let localUrl: string | null = null;
    if (tunnel.localGatewayUrl !== null && tunnel.localGatewayUrl !== undefined) {
      try {
        localUrl = normalizeLocalSshGatewayUrl(tunnel.localGatewayUrl);
      } catch {
        await this.cleanupUnattachedTunnel(tunnel, 'blocked');
        throw sshDirectClientError('ssh_tunnel_url_invalid');
      }
    } else if (typeof tunnel.openMobileProtocolStream !== 'function') {
      await this.cleanupUnattachedTunnel(tunnel, 'blocked');
      throw sshDirectClientError('ssh_transport_unavailable');
    }

    this.tunnel = tunnel;
    this.localUrl = localUrl;
    this.authorizationContext = context;
    this.state = 'connected';

    const client = this;
    return {
      get state() {
        return client.state;
      },
      get localGatewayUrl() {
        return client.localUrl;
      },
      ...(tunnel.openMobileProtocolStream
        ? { openMobileProtocolStream: () => tunnel.openMobileProtocolStream!() }
        : {}),
      close: () => client.close(),
      refreshAuthorization: () => client.refreshAuthorization(),
    };
  }

  async close(): Promise<void> {
    const tunnel = this.tunnel;
    if (!tunnel) {
      this.state = this.revoked
        ? 'revoked'
        : this.state === 'degraded'
          ? 'degraded'
          : 'disconnected';
      return;
    }
    try {
      await tunnel.close();
      this.tunnel = null;
      this.localUrl = null;
      this.state = this.revoked ? 'revoked' : 'disconnected';
    } catch {
      this.state = 'degraded';
      throw sshDirectClientError('ssh_tunnel_close_failed');
    }
  }

  async revoke(): Promise<void> {
    this.revoked = true;
    const pending = this.connectTask;
    if (pending) {
      try {
        await pending;
      } catch (error) {
        if (
          error instanceof SshDirectClientError &&
          error.code === 'ssh_tunnel_close_failed'
        ) {
          throw error;
        }
      }
    }
    await this.close();
    if (this.state !== 'degraded') this.state = 'revoked';
  }

  private async refreshAuthorization(): Promise<boolean> {
    const context = this.authorizationContext;
    if (!context || this.state !== 'connected') return false;
    const authorized = await this.isAuthorized(context);
    if (!authorized) {
      await this.revoke();
      return false;
    }
    return true;
  }

  private async isAuthorized(
    context: Readonly<SshDirectAuthorizationContext>,
  ): Promise<boolean> {
    try {
      return await this.authorizer.isAuthorized(context);
    } catch {
      return false;
    }
  }
}
