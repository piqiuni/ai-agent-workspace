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

function isMissingNativeSshCredential(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  const code = (error as { readonly code?: unknown }).code;
  return (
    code === 'ssh_credential_unavailable' ||
    code === 'ssh_route_not_approved' ||
    code === 'ssh_session_revoked' ||
    code === 'ssh_authorization_revoked'
  );
}

export async function removeApprovedGatewayServerKeys(input: {
  readonly record: ApprovedGatewayRecord;
  readonly sshCredentials?: SshRouteCredentialManager;
  readonly authorizedKeyUploader: SshAuthorizedKeyUploader;
}): Promise<void> {
  const sshRoutes = input.record.routes.filter(
    (route) => route.kind === 'ssh',
  );
  if (sshRoutes.length === 0 || !input.sshCredentials) return;
  const credentials = input.sshCredentials;
  const remove = input.authorizedKeyUploader.remove?.bind(input.authorizedKeyUploader);
  if (!remove) throw new Error('ssh_key_provisioning_failed');
  for (const route of sshRoutes) {
    if (route.kind !== 'ssh') continue;
    let current;
    try {
      current = await credentials.authorize({
        gatewayId: input.record.gateway.id,
        deviceId: input.record.deviceId,
        route,
        grantRevision: input.record.grantRevision,
      });
    } catch (error) {
      if (isMissingNativeSshCredential(error)) continue;
      throw error;
    }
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

export async function forgetApprovedGatewaySelection(input: {
  readonly record: ApprovedGatewayRecord;
  readonly sshCredentials?: SshRouteCredentialManager;
  readonly authorizedKeyUploader: SshAuthorizedKeyUploader;
  readonly revokeLocal: () => Promise<void>;
  readonly removeMetadata: () => Promise<void>;
}): Promise<void> {
  await removeApprovedGatewayServerKeys(input);
  try {
    await input.revokeLocal();
  } catch (error) {
    if (!isMissingNativeSshCredential(error)) throw error;
  }
  await input.removeMetadata();
}
