import { NativeModule, requireNativeModule } from 'expo';

export type NativeBytePayload = ArrayBuffer | ArrayBufferView | number[];

export interface SovrelMobileSecurityModule extends NativeModule<{}> {
  readonly contractVersion: 1;
  getCapabilities(): Promise<Record<string, unknown>>;
  getOrCreateDeviceIdentity(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  verifyGatewayIdentity(input: Record<string, unknown>): Promise<void>;
  beginPairingEnrollment(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  probePairing(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  applyPairingDecision(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  issueRelayJoinCredential(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  storeRelayJoinCredential(input: Record<string, unknown>): Promise<void>;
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
}

export default requireNativeModule<SovrelMobileSecurityModule>('SovrelMobileSecurity');
