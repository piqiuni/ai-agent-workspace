import type {
  BinaryTransferFrame,
  CapabilityDescriptor,
  CapabilityMethodDescriptor,
  JsonObject,
  JsonValue,
  MethodSafety,
  OpaqueResourceRef,
  OperationLookup,
  OperationReceipt,
  ProtocolError,
  ProtocolLimits,
  ProtocolMessage,
  Request,
  StreamCursor,
  SubscribeParams,
} from "@sovrel/mobile-contracts";
import type {
  MobileCapability,
  MobileGrantConstraints,
  MobileResourceKind,
} from "../identity/types.js";

export interface MobileAuthGrantScope {
  readonly capability: MobileCapability;
  readonly resource: {
    readonly kind: MobileResourceKind;
    readonly id: string;
  };
  readonly constraints: MobileGrantConstraints;
}

export interface MobileAuthContext {
  readonly userId: string;
  readonly deviceId: string;
  readonly gatewayId?: string;
  readonly grantRevision: string;
  readonly grants: readonly string[];
  readonly grantScopes?: readonly MobileAuthGrantScope[];
}

export interface MobileMethodCallContext {
  readonly auth: MobileAuthContext;
  readonly requestId: string;
  readonly method: string;
  readonly signal: AbortSignal;
  readonly now: number;
  readonly connectionId?: string;
  readonly connectionEpoch?: string;
}

export interface MobileOperationCallContext extends MobileMethodCallContext {
  readonly operationId: string;
  readonly fingerprint: string;
}

export type MobileReadHandler = (
  params: JsonObject,
  context: MobileMethodCallContext,
) => Promise<JsonValue> | JsonValue;

export type MobileStreamHandler = (
  params: SubscribeParams,
  context: MobileMethodCallContext,
) => Promise<PersistentReplayStream> | PersistentReplayStream;

export type MobileOperationHandlerResult =
  | {
      readonly state: "accepted" | "completed";
      readonly resultRef?: OpaqueResourceRef;
    }
  | {
      readonly state: "rejected" | "outcome_unknown";
      readonly error: ProtocolError;
      readonly resultRef?: OpaqueResourceRef;
    };

export type MobileOperationHandler = (
  params: JsonObject,
  context: MobileOperationCallContext,
) => Promise<MobileOperationHandlerResult> | MobileOperationHandlerResult;

export interface MobileBinaryTransferContext {
  readonly frame: BinaryTransferFrame;
  readonly auth: MobileAuthContext;
  readonly connectionId: string;
  readonly connectionEpoch: string;
}

export type MobileBinaryTransferHandler = (
  input: MobileBinaryTransferContext,
) => Promise<void> | void;

export type MobileParamsValidator = (params: JsonObject) => void;

export interface MobileMethodRegistrationBase {
  readonly capabilityId: string;
  readonly name: string;
  readonly revision: number;
  readonly safety: MethodSafety;
  readonly requiredGrant?: string;
  readonly validateParams?: MobileParamsValidator;
}

export interface MobileReadMethodRegistration extends MobileMethodRegistrationBase {
  readonly safety: "read";
  readonly timeoutMs?: number;
  readonly handler: MobileReadHandler;
}

export interface MobileStreamMethodRegistration extends MobileMethodRegistrationBase {
  readonly safety: "stream";
  readonly handler: MobileStreamHandler;
}

export interface MobileOperationMethodRegistration extends MobileMethodRegistrationBase {
  readonly safety: "operation";
  readonly handler: MobileOperationHandler;
}

export type MobileMethodRegistration =
  | MobileReadMethodRegistration
  | MobileStreamMethodRegistration
  | MobileOperationMethodRegistration;

export interface MobileCapabilityDeclaration {
  readonly id: string;
  readonly revision: number;
  readonly support: "supported" | "unsupported" | "unknown";
}

export interface ResolvedCapabilitySet {
  readonly capabilities: readonly CapabilityDescriptor[];
  readonly digest: string;
  readonly methods: ReadonlyMap<string, ResolvedMobileMethod>;
}

export interface ResolvedMobileMethod {
  readonly capability: CapabilityDescriptor;
  readonly descriptor: CapabilityMethodDescriptor;
  readonly registration: MobileMethodRegistration;
}

export interface OperationLedgerIdentity {
  readonly userId: string;
  readonly deviceId: string;
  readonly operationId: string;
}

export interface MobileOperationScope {
  readonly userId: string;
  readonly deviceId: string;
}

export interface MobileOperationRegistration extends OperationLedgerIdentity {
  readonly method: string;
  readonly capabilityId: string;
  readonly methodRevision: number;
  readonly fingerprint: string;
  readonly createdAt: number;
}

export type MobileOperationBeginResult =
  | { readonly kind: "new" }
  | { readonly kind: "existing"; readonly receipt: OperationReceipt }
  | { readonly kind: "expired" };

export type MobileOperationStatusResult =
  | OperationLookup
  | { readonly operationId: string; readonly state: "expired" };

export interface MobileOperationLedger {
  readonly durable: boolean;
  begin(registration: MobileOperationRegistration): Promise<MobileOperationBeginResult>;
  finish(input: {
    readonly userId: string;
    readonly deviceId: string;
    readonly operationId: string;
    readonly state: "accepted" | "completed" | "rejected" | "outcome_unknown";
    readonly resultRef?: OpaqueResourceRef;
    readonly error?: ProtocolError;
    readonly settledAt: number;
  }): Promise<OperationReceipt>;
  get(identity: OperationLedgerIdentity, now: number): Promise<MobileOperationStatusResult>;
  countOutcomeUnknown(scope: MobileOperationScope, now: number): number;
}

export interface ReplayLogEntry {
  readonly cursor: StreamCursor;
  readonly delta: JsonValue;
  readonly bytes: number;
}

export type StreamResumeResolution =
  | { readonly kind: "snapshot_first" }
  | {
      readonly kind: "replay_then_live";
      readonly events: readonly ReplayLogEntry[];
    }
  | {
      readonly kind: "resync";
      readonly reason:
        | "epoch_changed"
        | "cursor_expired"
        | "cursor_ahead"
        | "buffer_overrun"
        | "schema_changed"
        | "server_reset";
      readonly nextCursor: StreamCursor;
    };

export interface PersistentReplayStream {
  readonly topic: string;
  readonly streamId: string;
  readonly target?: OpaqueResourceRef;
  readonly limits: ProtocolLimits;
  currentCursor(): StreamCursor;
  snapshotPages(pageLimit?: number): readonly JsonValue[];
  resolveResume(fromCursor?: StreamCursor): StreamResumeResolution;
  entryAt(seq: number): ReplayLogEntry | undefined;
  subscribe(listener: () => void): () => void;
  appendDelta(delta: JsonValue): StreamCursor;
  resetSnapshot(pages: readonly JsonValue[]): StreamCursor;
}

export interface MobileProtocolSend {
  (message: ProtocolMessage): Promise<void> | void;
}

export interface MobileProtocolRuntimeOptions {
  readonly enabled?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly send: MobileProtocolSend;
  readonly auth: MobileAuthContext;
  readonly gatewayId?: string;
  readonly gatewayVersion: string;
  readonly registry: import("./capabilities.js").MobileProtocolRegistry;
  readonly protocolFeatures?: readonly string[];
  readonly limits?: Partial<ProtocolLimits>;
  readonly operationLedger: MobileOperationLedger;
  readonly connectionId?: string;
  readonly connectionEpoch?: string;
  readonly now?: () => number;
  readonly randomUUID?: () => string;
}

export interface MobileProtocolRequestRecord {
  readonly controller: AbortController;
  readonly safety: MethodSafety;
  readonly startedAt: number;
}

export interface MobileRequestEnvelope {
  readonly request: Request;
  readonly method: ResolvedMobileMethod | undefined;
}
