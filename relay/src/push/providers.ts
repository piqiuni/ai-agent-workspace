import type {
  OpaquePushEnvelope,
  PushPlatform,
  PushProviderName,
} from "./contracts.js";

export interface ProviderPushMessage {
  readonly token: string;
  readonly platform: PushPlatform;
  readonly envelope: OpaquePushEnvelope;
}

export type ProviderSendResult =
  | { readonly status: "accepted"; readonly receiptId: string }
  | { readonly status: "invalid_token"; readonly code: string }
  | {
      readonly status: "rejected_before_acceptance";
      readonly code: string;
      readonly retryable: boolean;
    }
  | { readonly status: "outcome_unknown"; readonly code: string }
  | { readonly status: "unavailable"; readonly code: string };

export interface PushProviderAdapter {
  readonly name: PushProviderName;
  isAvailable(): boolean;
  send(message: ProviderPushMessage): Promise<ProviderSendResult>;
}

/** Keeps provider output deterministic in tests without pretending delivery. */
export class FakePushProvider implements PushProviderAdapter {
  readonly calls: ProviderPushMessage[] = [];
  private readonly scripted: ProviderSendResult[] = [];
  private available = true;

  constructor(readonly name: PushProviderName) {}

  setAvailable(available: boolean): void {
    this.available = available;
  }

  enqueue(...results: ProviderSendResult[]): void {
    this.scripted.push(...results);
  }

  isAvailable(): boolean {
    return this.available;
  }

  async send(message: ProviderPushMessage): Promise<ProviderSendResult> {
    this.calls.push({
      token: message.token,
      platform: message.platform,
      envelope: Object.freeze({ ...message.envelope }),
    });
    return (
      this.scripted.shift() ?? {
        status: "accepted",
        receiptId: `fake:${this.name}:${this.calls.length}`,
      }
    );
  }
}

/** Explicit adapter for a self-hosted Relay with no APNs/FCM credentials. */
export class UnavailablePushProvider implements PushProviderAdapter {
  readonly calls: ProviderPushMessage[] = [];

  constructor(readonly name: PushProviderName) {}

  isAvailable(): boolean {
    return false;
  }

  async send(message: ProviderPushMessage): Promise<ProviderSendResult> {
    this.calls.push(message);
    return { status: "unavailable", code: "provider_unconfigured" };
  }
}

export type ApnsPushAdapter = PushProviderAdapter & { readonly name: "apns" };
export type FcmPushAdapter = PushProviderAdapter & { readonly name: "fcm" };
