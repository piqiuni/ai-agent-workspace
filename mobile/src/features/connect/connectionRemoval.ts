import type {
  SshAuthorizedKeyRemovalRequest,
  SshAuthorizedKeyUploader,
  SshRouteCredentialManager,
} from '../../transport/ssh/routeCredentials';
import type { ApprovedGatewayRecord } from './types';

export async function cleanupFailedSshRotation(input: {
  readonly authorizedKeyUploader: SshAuthorizedKeyUploader;
  readonly stagedRequest: SshAuthorizedKeyRemovalRequest;
}): Promise<void> {
  const cleanup = input.authorizedKeyUploader.cleanup?.bind(input.authorizedKeyUploader);
  if (!cleanup) return;
  try {
    await cleanup(input.stagedRequest);
  } catch {
    // A staged cleanup is best effort; it never revokes the working route or grants.
  }
}

export async function removeApprovedGatewayServerKeys(input: {
  readonly record: ApprovedGatewayRecord;
  readonly sshCredentials?: SshRouteCredentialManager;
  readonly authorizedKeyUploader: SshAuthorizedKeyUploader;
}): Promise<void> {
  const sshRoutes = input.record.routes.filter(
    (route) => route.kind === 'ssh',
  );
  if (sshRoutes.length === 0) return;
  const credentials = input.sshCredentials;
  const remove = input.authorizedKeyUploader.remove?.bind(input.authorizedKeyUploader);
  if (!credentials || !remove) throw new Error('ssh_key_provisioning_failed');
  for (const route of sshRoutes) {
    if (route.kind !== 'ssh') continue;
    const current = await credentials.authorize({
      gatewayId: input.record.gateway.id,
      deviceId: input.record.deviceId,
      route,
      grantRevision: input.record.grantRevision,
    });
    await remove({
      gatewayId: input.record.gateway.id,
      deviceId: input.record.deviceId,
      bootstrapDigest: input.record.bootstrapDigest,
      route,
      routeHandle: current.routeHandle,
      keyHandle: current.keyHandle,
      publicKey: current.publicKey,
      keyFingerprint: current.fingerprint,
    });
  }
}
