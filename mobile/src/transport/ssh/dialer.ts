import {
  SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT,
  SSH_DIRECT_MIN_LOOPBACK_PORT,
  SshDirectClientError,
  sshDirectClientError,
  type SshDirectChannel,
  type SshDirectDialInput,
  type SshDirectDialer,
  type SshDirectNativeAdapter,
  type SshDirectPolicy,
} from './contracts';
import {
  SshDirectClient,
  type SshDirectAuthorizationContext,
  type SshDirectAuthorizer,
} from './controller';
import {
  assertOpaqueSshRouteHandle,
  assertSshDirectPolicyMatchesRoute,
} from './nativeAdapter';
import { SshDirectFramedChannel } from './stream';

export interface ResolvedSshDirectDial {
  readonly policy: SshDirectPolicy;
  readonly routeHandle: string;
  readonly credentialHandle: string;
  isAuthorized?(
    context: Readonly<SshDirectAuthorizationContext>,
  ): Promise<boolean> | boolean;
  invalidateAuthorization?(): Promise<void>;
}

export interface SshDirectDialerOptions {
  readonly adapter: SshDirectNativeAdapter;
  resolveDial(
    input: Readonly<SshDirectDialInput>,
  ): Promise<ResolvedSshDirectDial> | ResolvedSshDirectDial;
}

export function createSshDirectDialer(options: SshDirectDialerOptions): SshDirectDialer {
  if (
    !options ||
    typeof options.adapter?.connectFixedForward !== 'function' ||
    typeof options.resolveDial !== 'function'
  ) {
    throw new TypeError('invalid_ssh_direct_dialer');
  }
  const quarantinedClients = new Set<SshDirectClient>();
  let recovery: Promise<void> | null = null;
  const quarantine = (client: SshDirectClient | null): void => {
    if (client?.getState() === 'degraded') quarantinedClients.add(client);
  };
  const recoverQuarantined = (): Promise<void> => {
    if (quarantinedClients.size === 0) return Promise.resolve();
    if (recovery) return recovery;
    recovery = (async () => {
      for (const client of [...quarantinedClients]) {
        try {
          await client.close();
        } catch {
          throw sshDirectClientError('ssh_tunnel_close_failed');
        }
        if (client.getState() === 'degraded') {
          throw sshDirectClientError('ssh_tunnel_close_failed');
        }
        quarantinedClients.delete(client);
      }
    })().finally(() => {
      recovery = null;
    });
    return recovery;
  };

  return {
    close: recoverQuarantined,
    async dial(input): Promise<SshDirectChannel> {
      assertDialInput(input);
      await recoverQuarantined();
      throwIfAborted(input.signal);
      let client: SshDirectClient | null = null;
      try {
        const resolved = await options.resolveDial(input);
        assertSshDirectPolicyMatchesRoute(
          resolved.policy,
          input.route,
          input.gatewayId,
        );
        assertOpaqueSshRouteHandle(resolved.routeHandle);
        if (
          input.pairing &&
          resolved.policy.descriptor.mobileProtocolPort !== input.route.mobileProtocolPort
        ) {
          throw sshDirectClientError('ssh_policy_invalid');
        }
        const context: SshDirectAuthorizationContext = input.pairing
          ? {
              deviceId: input.deviceId,
              grantRevision: 0,
              pairing: true,
            }
          : {
              deviceId: input.deviceId,
              grantRevision: input.grantRevision,
            };
        const authorizer: SshDirectAuthorizer = {
          async isAuthorized(candidate) {
            if (
              candidate.deviceId !== context.deviceId ||
              candidate.grantRevision !== context.grantRevision ||
              (candidate.pairing === true) !== (context.pairing === true)
            ) {
              return false;
            }
            try {
              return resolved.isAuthorized
                ? (await resolved.isAuthorized(candidate)) === true
                : true;
            } catch {
              return false;
            }
          },
        };
        client = new SshDirectClient(options.adapter, authorizer);
        const activeClient = client;
        throwIfAborted(input.signal);
        const connection = await withAbort(
          activeClient.connect(
            resolved.policy,
            resolved.routeHandle,
            resolved.credentialHandle,
            context,
          ),
          input.signal,
          () => activeClient.revoke(),
        );
        if (input.signal?.aborted) {
          await activeClient.revoke();
          throw sshDirectClientError('ssh_session_revoked');
        }
        if (!connection.openMobileProtocolStream) {
          await connection.close();
          throw sshDirectClientError('ssh_transport_unavailable');
        }
        let stream;
        try {
          stream = await withAbort(
            connection.openMobileProtocolStream(),
            input.signal,
            () => activeClient.revoke(),
          );
        } catch (error) {
          if (
            error instanceof SshDirectClientError &&
            (error.code === 'ssh_session_revoked' ||
              error.code === 'ssh_tunnel_close_failed')
          ) {
            throw error;
          }
          await connection.close();
          throw sshDirectClientError('ssh_transport_unavailable');
        }
        if (input.signal?.aborted) {
          await activeClient.revoke();
          throw sshDirectClientError('ssh_session_revoked');
        }
        return new SshDirectFramedChannel({
          stream,
          closeTunnel: async () => {
            try {
              await connection.close();
            } catch (error) {
              quarantine(activeClient);
              throw error;
            }
          },
          signal: input.signal,
          route: input.route,
          invalidateAuthorization: resolved.invalidateAuthorization
            ? async () => {
                try {
                  await resolved.invalidateAuthorization?.();
                } finally {
                  await activeClient.revoke();
                }
              }
            : undefined,
        });
      } catch (error) {
        quarantine(client);
        throw error;
      }
    },
  };
}

export function createUnavailableSshDirectDialer(): SshDirectDialer {
  return {
    async dial(): Promise<SshDirectChannel> {
      throw sshDirectClientError('ssh_transport_unavailable');
    },
  };
}

function assertDialInput(input: SshDirectDialInput): void {
  if (
    !input ||
    !input.route ||
    input.route.kind !== 'ssh' ||
    !Number.isSafeInteger(input.route.mobileProtocolPort) ||
    input.route.mobileProtocolPort < SSH_DIRECT_MIN_LOOPBACK_PORT ||
    input.route.mobileProtocolPort > 65_535 ||
    input.route.mobileProtocolPort === SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT ||
    input.route.mobileProtocolPort === input.route.port ||
    typeof input.deviceId !== 'string' ||
    input.deviceId.length === 0 ||
    !Number.isSafeInteger(input.grantRevision) ||
    (input.pairing ? input.grantRevision !== 0 : input.grantRevision < 1)
  ) {
    throw sshDirectClientError('ssh_policy_invalid');
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw sshDirectClientError('ssh_session_revoked');
}

async function withAbort<T>(
  operation: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort: () => Promise<void>,
): Promise<T> {
  if (!signal) return operation;
  throwIfAborted(signal);
  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    let cleanup: Promise<SshDirectClientError> | null = null;
    let onAbortEvent: () => void = () => {};
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbortEvent);
      action();
    };
    const runAbortCleanup = (): void => {
      cleanup ??= Promise.resolve()
        .then(onAbort)
        .then(
          () => sshDirectClientError('ssh_session_revoked'),
          (error: unknown) =>
            error instanceof SshDirectClientError
              ? error
              : sshDirectClientError('ssh_tunnel_close_failed'),
        );
      void cleanup.then((error) => finish(() => reject(error)));
    };
    onAbortEvent = () => runAbortCleanup();
    signal.addEventListener('abort', onAbortEvent, { once: true });
    operation.then(
      (value) => {
        if (signal.aborted) {
          runAbortCleanup();
        } else {
          finish(() => resolve(value));
        }
      },
      (error) => {
        if (cleanup) {
          void cleanup.then((cleanupError) =>
            finish(() =>
              reject(
                error instanceof SshDirectClientError &&
                  error.code === 'ssh_tunnel_close_failed'
                  ? error
                  : cleanupError,
              ),
            ),
          );
          return;
        }
        finish(() => reject(error));
      },
    );
  });
}
