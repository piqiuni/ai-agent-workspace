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
import { assertSshDirectPolicyMatchesRoute } from './nativeAdapter';
import { SshDirectFramedChannel } from './stream';

export interface ResolvedSshDirectDial {
  readonly policy: SshDirectPolicy;
  readonly credentialHandle: string;
  isAuthorized?(
    context: Readonly<SshDirectAuthorizationContext>,
  ): Promise<boolean> | boolean;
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
  return {
    async dial(input): Promise<SshDirectChannel> {
      assertDialInput(input);
      throwIfAborted(input.signal);
      const resolved = await options.resolveDial(input);
      assertSshDirectPolicyMatchesRoute(resolved.policy, input.route);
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
      const client = new SshDirectClient(options.adapter, authorizer);
      throwIfAborted(input.signal);
      const connection = await withAbort(
        client.connect(resolved.policy, resolved.credentialHandle, context),
        input.signal,
        () => {
          void client.revoke().catch(() => {});
        },
      );
      throwIfAborted(input.signal);
      if (!connection.openMobileProtocolStream) {
        await connection.close().catch(() => {});
        throw sshDirectClientError('ssh_transport_unavailable');
      }
      let stream;
      try {
        stream = await connection.openMobileProtocolStream();
      } catch {
        await connection.close().catch(() => {});
        throw sshDirectClientError('ssh_transport_unavailable');
      }
      return new SshDirectFramedChannel({
        stream,
        closeTunnel: () => connection.close(),
        signal: input.signal,
        route: input.route,
      });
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
  onAbort: () => void,
): Promise<T> {
  if (!signal) return operation;
  throwIfAborted(signal);
  return await new Promise<T>((resolve, reject) => {
    const abort = (): void => {
      onAbort();
      reject(new SshDirectClientError('ssh_session_revoked'));
    };
    signal.addEventListener('abort', abort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        if (signal.aborted) {
          onAbort();
          reject(new SshDirectClientError('ssh_session_revoked'));
        } else {
          resolve(value);
        }
      },
      (error) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}
