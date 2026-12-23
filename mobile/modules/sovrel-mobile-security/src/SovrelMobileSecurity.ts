import { NativeModule, requireNativeModule } from 'expo';

export type NativeBytePayload = ArrayBuffer | ArrayBufferView | number[];

export interface SovrelMobileSecurityModule extends NativeModule<{}> {
  readonly contractVersion: 1;
  getCapabilities(): Promise<Record<string, unknown>>;
  getOrCreateDeviceIdentity(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  verifyGatewayIdentity(input: Record<string, unknown>): Promise<void>;
  beginPairingEnrollment(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  probePairing(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  markPairingSubmitted(requestId: string): Promise<void>;
  applyPairingDecision(input: Record<string, unknown>): Promise<void>;
  getRelayCredentialStatus(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  applyRelayCredentialRefresh(input: Record<string, unknown>): Promise<void>;
  relayOpen(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  relaySend(handleId: string, frame: NativeBytePayload): Promise<void>;
  relayPoll(handleId: string, timeoutMs: number): Promise<Record<string, unknown>>;
  relayClose(handleId: string, code: number, reason: string): Promise<void>;
  revokeDevice(input: Record<string, unknown>): Promise<void>;
  e2eeStartInitiator(input: Record<string, unknown>): Promise<string>;
  e2eeCreateInitiatorMessage(handleId: string): Promise<NativeBytePayload>;
  e2eeAcceptResponderMessage(
    handleId: string,
    responderMessage: NativeBytePayload,
  ): Promise<void>;
  e2eeFinishInitiator(
    handleId: string,
    expectedGatewayStaticPublicKey: NativeBytePayload,
  ): Promise<void>;
  e2eeSeal(handleId: string, payload: NativeBytePayload): Promise<NativeBytePayload>;
  e2eeOpen(handleId: string, ciphertext: NativeBytePayload): Promise<NativeBytePayload>;
  e2eeClose(handleId: string): Promise<void>;
  sshRoutePrepare(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  sshRouteAuthorize(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  sshRoutesRevoke(input: Record<string, unknown>): Promise<void>;
  sshKeyExport(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  sshKeyRotate(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  sshKeyRevoke(input: Record<string, unknown>): Promise<void>;
  sshOpenFixedForward(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  sshPoll(handleId: string, timeoutMs: number): Promise<Record<string, unknown>>;
  sshSend(handleId: string, frame: NativeBytePayload): Promise<void>;
  sshClose(handleId: string): Promise<void>;
}

export default requireNativeModule<SovrelMobileSecurityModule>('SovrelMobileSecurity');
