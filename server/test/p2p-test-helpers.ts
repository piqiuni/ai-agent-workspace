import crypto from "node:crypto";
import {
  P2P_WIRE_VERSION,
  bytesToHex,
  buildSessionScope,
  canonicalSignalingEnvelopeBytes,
  createSignalingPhaseBindingMaterial,
  deriveCandidateEnvelopeDigest,
  encodeCandidateTicketDigestInput,
  encodeSessionScopeDigestInput,
  parseAnswerDescription,
  parseCandidateTicket,
  parseOfferDescription,
  parseSignalingEnvelope,
  type CandidateDescriptor,
  type CandidateEnvelope,
  type CandidateTicket,
  type P2pBindingMaterial,
  type SignalingEnvelope,
  type SignalingPhaseBindingMaterial,
} from "@sovrel/p2p-transport";

import { gatewayP2pSha256, sha256Hex } from "../src/mobile/p2p/binding.js";
import { offerDescriptionFromSdp } from "../src/mobile/p2p/sdp.js";
import type {
  GatewayP2pDataChannel,
  GatewayP2pNoiseBinding,
  GatewayP2pNoiseEngine,
  GatewayP2pNoiseHandshake,
  GatewayP2pNoiseSession,
  GatewayP2pPeerConnection,
  GatewayP2pProtocolConnection,
  GatewayP2pProtocolConnectionFactoryInput,
  GatewayP2pRtcConfig,
  GatewayP2pRuntime,
  GatewayP2pRuntimeFactory,
  GatewayP2pTimers,
} from "../src/mobile/p2p/types.js";
import type { GatewayP2pAuthoritySnapshot } from "../src/mobile/p2p/types.js";
import type { MobileAuthContext } from "../src/mobile/protocol/types.js";

export const GATEWAY_ID = "gw:v1:11111111-1111-4111-8111-111111111111";
export const DEVICE_ID = "dev:v1:22222222-2222-4222-8222-222222222222";
export const USER_ID = "owner-1";
export const ROUTE_ID = "route_issue_467_test_01";
export const CONNECTION_ID = "connection-issue-467";
export const SESSION_ID = "33333333-3333-4333-8333-333333333333";
export const ISSUED_AT = 1_800_000_000_000;

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

export function fingerprint(fillByte: number): string {
  return Array.from({ length: 32 }, () =>
    fillByte.toString(16).padStart(2, "0").toUpperCase(),
  ).join(":");
}

export function makeSdp(input: {
  readonly type: "offer" | "answer";
  readonly iceUfrag: string;
  readonly icePassword: string;
  readonly fingerprint: string;
  readonly mid?: string;
  readonly maxMessageSize?: number;
  readonly setup?: "actpass" | "active" | "passive";
}): string {
  const mid = input.mid ?? "0";
  const maxMessageSize = input.maxMessageSize ?? 262_144;
  const setup =
    input.setup ?? (input.type === "offer" ? "actpass" : "active");
  return [
    "v=0",
    "o=rtc 1 0 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "a=group:BUNDLE 0",
    "a=msid-semantic:WMS *",
    "a=ice-options:ice2 trickle",
    `a=fingerprint:sha-256 ${input.fingerprint}`,
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "c=IN IP4 0.0.0.0",
    `a=mid:${mid}`,
    "a=sendrecv",
    "a=sctp-port:5000",
    `a=max-message-size:${maxMessageSize}`,
    `a=setup:${setup}`,
    `a=ice-ufrag:${input.iceUfrag}`,
    `a=ice-pwd:${input.icePassword}`,
    "",
  ].join("\r\n");
}

export interface TicketFixture {
  readonly ticket: CandidateTicket;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly gatewayEdPublicKey: Uint8Array;
  readonly gatewayEdPrivateKey: crypto.KeyObject;
  readonly deviceX25519PublicKey: string;
  readonly deviceX25519PrivateKey: Uint8Array;
}

export function makeTicketFixture(
  overrides: Partial<TicketOverrides> = {},
): TicketFixture {
  const gatewayKeys = crypto.generateKeyPairSync("ed25519");
  return issueTicketFixture(gatewayKeys, overrides);
}

export function makeTicketFixtures(
  overridesList: readonly Partial<TicketOverrides>[],
): TicketFixture[] {
  const gatewayKeys = crypto.generateKeyPairSync("ed25519");
  return overridesList.map((overrides) =>
    issueTicketFixture(gatewayKeys, overrides),
  );
}

function issueTicketFixture(
  gatewayKeys: crypto.KeyPairKeyObjectResult,
  overrides: Partial<TicketOverrides>,
): TicketFixture {
  const issuedAt = overrides.issuedAt ?? ISSUED_AT;
  const expiresAt = issuedAt + 15_000;
  const deviceKeys = crypto.generateKeyPairSync("x25519");
  const gatewayEdPublicKey = Uint8Array.from(
    Buffer.from(
      (gatewayKeys.publicKey.export({ format: "jwk" }) as { x: string }).x,
      "base64url",
    ),
  );
  const deviceX25519PublicKey = (
    deviceKeys.publicKey.export({ format: "jwk" }) as { x: string }
  ).x;
  const unsigned = rawTicket({
    issuedAt,
    expiresAt,
    ...overrides,
  });
  const preimage = encodeTicketForSignature(unsigned);
  const signature = crypto
    .sign(null, Buffer.from(preimage), gatewayKeys.privateKey)
    .toString("hex");
  const ticket = parseCandidateTicket({
    ...unsigned,
    authContext: { ...unsigned.authContext, signature },
  });
  return Object.freeze({
    ticket,
    issuedAt,
    expiresAt,
    gatewayEdPublicKey,
    gatewayEdPrivateKey: gatewayKeys.privateKey,
    deviceX25519PublicKey,
    deviceX25519PrivateKey: Uint8Array.from(
      Buffer.from(
        (deviceKeys.privateKey.export({ format: "jwk" }) as { d: string }).d,
        "base64url",
      ),
    ),
  });
}

function encodeTicketForSignature(ticket: ReturnType<typeof rawTicket>): Uint8Array {
  return encodeCandidateTicketDigestInput(parseCandidateTicket(ticket));
}

interface TicketOverrides {
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly deviceId?: string;
  readonly p2pSessionId?: string;
  readonly candidatePolicy?: CandidateTicket["candidatePolicy"];
  readonly allowedIceProfiles?: CandidateTicket["allowedIceProfiles"];
  readonly limits?: CandidateTicket["limits"];
  readonly routeGeneration?: number;
  readonly grantRevision?: number;
  readonly p2pPolicyRevision?: number;
  readonly killGeneration?: number;
  readonly deviceKeyEpoch?: number;
  readonly connectionNonce?: string;
  readonly capabilitySetDigest?: string;
}

function rawTicket(overrides: TicketOverrides) {
  const capabilitySetDigest =
    overrides.capabilitySetDigest ??
    sha256Hex(Buffer.from("approved-mobile-grants"));
  const bootstrapDigest = bytesToHex(Buffer.alloc(32, 0x22));
  const connectionNonce = overrides.connectionNonce ?? bytesToHex(Buffer.alloc(32, 0x33));
  return {
    v: 1 as const,
    bindingVersion: "p2p-binding-v1" as const,
    protocolVersion: "mobile-protocol-v1" as const,
    transportVersion: "p2p-transport-v1" as const,
    signalingVersion: "p2p-signaling-v1" as const,
    gatewayId: GATEWAY_ID,
    deviceId: overrides.deviceId ?? DEVICE_ID,
    gatewayKeyEpoch: 1,
    deviceKeyEpoch: overrides.deviceKeyEpoch ?? 1,
    grantRevision: overrides.grantRevision ?? 1,
    capabilitySetDigest,
    p2pPolicyRevision: overrides.p2pPolicyRevision ?? 1,
    killGeneration: overrides.killGeneration ?? 1,
    routeGeneration: overrides.routeGeneration ?? 1,
    p2pSessionId: overrides.p2pSessionId ?? SESSION_ID,
    bootstrapDigest,
    connectionNonce,
    offererRole: "mobile" as const,
    answererRole: "gateway" as const,
    allowedIceProfiles: overrides.allowedIceProfiles ?? [
      {
        id: "ice.host-only-v1",
        transport: "udp" as const,
        stunMode: "none" as const,
        turnEnabled: false as const,
        publicStunEnabled: false as const,
      },
    ],
    candidatePolicy: overrides.candidatePolicy ?? {
      gatherHost: true,
      gatherSrflx: false,
      gatherRelay: false as const,
      trickle: true as const,
      maxCandidatesPerEnd: 8,
    },
    limits: overrides.limits ?? {
      maxCandidatesPerEnd: 8,
      maxSignalingEnvelopes: 32,
      maxEnvelopeBytes: 64 * 1024,
      maxTotalCiphertextBytes: 256 * 1024,
      maxLogicalMessageBytes: 512 * 1024,
      maxFragments: 16,
    },
    issuedAt: overrides.issuedAt,
    expiresAt: overrides.expiresAt,
    authContext: {
      authority: "gateway" as const,
      algorithm: "ed25519" as const,
      signerKeyEpoch: 1,
      signature: "0".repeat(128),
    },
  };
}

export function makeAuthority(
  fixture: TicketFixture,
  overrides: Partial<GatewayP2pAuthoritySnapshot> = {},
): GatewayP2pAuthoritySnapshot {
  const ticket = fixture.ticket;
  const auth: MobileAuthContext = {
    userId: USER_ID,
    deviceId: ticket.deviceId,
    grantRevision: String(ticket.grantRevision),
    grants: ["sessions.read", "sessions.write"],
  };
  return Object.freeze({
    auth,
    gatewayId: ticket.gatewayId,
    deviceId: ticket.deviceId,
    gatewayKeyEpoch: ticket.gatewayKeyEpoch,
    deviceKeyEpoch: ticket.deviceKeyEpoch,
    grantRevision: ticket.grantRevision,
    routeGeneration: ticket.routeGeneration,
    p2pPolicyRevision: ticket.p2pPolicyRevision,
    killGeneration: ticket.killGeneration,
    capabilitySetDigest: ticket.capabilitySetDigest,
    bootstrapDigest: ticket.bootstrapDigest,
    relayRouteId: ROUTE_ID,
    relaySessionId: CONNECTION_ID,
    relayHealthy: true,
    lease: {
      sessionStartedAt: ticket.issuedAt,
      issuedAt: ticket.issuedAt,
      expiresAt: ticket.issuedAt + 60_000,
      absoluteExpiresAt: ticket.issuedAt + 8 * 60 * 60 * 1_000,
    },
    expectedDeviceX25519PublicKey: Uint8Array.from(
      Buffer.from(fixture.deviceX25519PublicKey, "base64url"),
    ),
    ...overrides,
  });
}

export function makeProjection(
  fixture: TicketFixture,
  overrides: { readonly routeId?: string; readonly connectionId?: string } = {},
) {
  const candidateTicketDigest = bytesToHex(
    gatewayP2pSha256(encodeCandidateTicketDigestInput(fixture.ticket)),
  );
  const scope = scopeFor(fixture.ticket, candidateTicketDigest);
  return Object.freeze({
    authenticated: true as const,
    role: "mobile" as const,
    connectionId: overrides.connectionId ?? CONNECTION_ID,
    routeId: overrides.routeId ?? ROUTE_ID,
    ticket: fixture.ticket,
    candidateTicketDigest,
    sessionScopeDigest: scope,
  });
}

function scopeFor(ticket: CandidateTicket, candidateTicketDigest: string): string {
  return bytesToHex(
    gatewayP2pSha256(
      encodeSessionScopeDigestInput(buildSessionScope(ticket, candidateTicketDigest)),
    ),
  );
}

export function makeOffer(input: {
  readonly fixture: TicketFixture;
  readonly sentAt?: number;
  readonly sdp?: string;
}): {
  readonly offer: ReturnType<typeof parseOfferDescription>;
  readonly envelope: ReturnType<typeof parseSignalingEnvelope>;
  readonly phaseMaterial: SignalingPhaseBindingMaterial;
} {
  const { fixture } = input;
  const sdp =
    input.sdp ??
    makeSdp({
      type: "offer",
      iceUfrag: "offerUfrag",
      icePassword: "offerPassword123456",
      fingerprint: fingerprint(0xab),
    });
  const offer = offerDescriptionFromSdp(sdp, fixture.ticket.candidatePolicy);
  const phaseMaterial = createSignalingPhaseBindingMaterial(
    fixture.ticket,
    offer,
    gatewayP2pSha256,
  );
  const sentAt = input.sentAt ?? fixture.issuedAt;
  const envelope = parseSignalingEnvelope({
    v: P2P_WIRE_VERSION,
    type: "offer",
    p2pSessionId: fixture.ticket.p2pSessionId,
    senderRole: "mobile",
    seq: 1,
    nonce: bytesToHex(Buffer.alloc(32, 0x44)),
    sentAt,
    expiresAt: fixture.expiresAt,
    sessionScopeDigest: phaseMaterial.sessionScopeDigest,
    signalingBindingDigest: phaseMaterial.signalingBindingDigest,
    offerDigest: phaseMaterial.offerDigest,
    webrtcDescription: offer,
  });
  return { offer, envelope, phaseMaterial };
}

export function makeAnswerDescription(fixture: TicketFixture, sdp?: string) {
  return parseAnswerDescription({
    descriptionType: "answer",
    sdp:
      sdp ??
      makeSdp({
        type: "answer",
        iceUfrag: "answerUfrag",
        icePassword: "answerPassword12345",
        fingerprint: fingerprint(0xcd),
      }),
    iceUfrag: "answerUfrag",
    icePassword: "answerPassword12345",
    dtlsRole: "active",
    dtlsFingerprints: [{ algorithm: "sha-256", value: fingerprint(0xcd) }],
    candidatePolicy: fixture.ticket.candidatePolicy,
  });
}

export function makeCandidateBatchForMobile(input: {
  readonly fixture: TicketFixture;
  readonly material: SignalingPhaseBindingMaterial | P2pBindingMaterial;
  readonly seq: number;
  readonly nonceByte: number;
  readonly sentAt: number;
  readonly candidates: readonly { readonly index: number; readonly candidate: CandidateDescriptor }[];
}): SignalingEnvelope {
  const { fixture, material } = input;
  const finalDigest = material.stage === "final" ? material.p2pBindingDigest : undefined;
  const candidates: CandidateEnvelope[] = input.candidates.map(({ index, candidate }) => {
    const unsigned = {
      v: P2P_WIRE_VERSION,
      p2pSessionId: fixture.ticket.p2pSessionId,
      senderRole: "mobile" as const,
      sessionScopeDigest: material.sessionScopeDigest,
      signalingBindingDigest: material.signalingBindingDigest,
      ...(finalDigest === undefined ? {} : { p2pBindingDigest: finalDigest }),
      candidateIndex: index,
      candidate,
      candidateDigest: "",
    } satisfies CandidateEnvelope;
    return {
      ...unsigned,
      candidateDigest: deriveCandidateEnvelopeDigest(unsigned, gatewayP2pSha256),
    };
  });
  return parseSignalingEnvelope({
    v: P2P_WIRE_VERSION,
    type: "candidate-batch",
    p2pSessionId: fixture.ticket.p2pSessionId,
    senderRole: "mobile",
    seq: input.seq,
    nonce: bytesToHex(Buffer.alloc(32, input.nonceByte)),
    sentAt: input.sentAt,
    expiresAt: fixture.expiresAt,
    sessionScopeDigest: material.sessionScopeDigest,
    signalingBindingDigest: material.signalingBindingDigest,
    ...(finalDigest === undefined ? {} : { p2pBindingDigest: finalDigest }),
    candidates,
  });
}

export function makeEndOfCandidatesForMobile(input: {
  readonly fixture: TicketFixture;
  readonly material: SignalingPhaseBindingMaterial | P2pBindingMaterial;
  readonly seq: number;
  readonly nonceByte: number;
  readonly sentAt: number;
  readonly candidateCount: number;
}): SignalingEnvelope {
  const finalDigest = input.material.stage === "final"
    ? input.material.p2pBindingDigest
    : undefined;
  return parseSignalingEnvelope({
    v: P2P_WIRE_VERSION,
    type: "end-of-candidates",
    p2pSessionId: input.fixture.ticket.p2pSessionId,
    senderRole: "mobile",
    seq: input.seq,
    nonce: bytesToHex(Buffer.alloc(32, input.nonceByte)),
    sentAt: input.sentAt,
    expiresAt: input.fixture.expiresAt,
    sessionScopeDigest: input.material.sessionScopeDigest,
    signalingBindingDigest: input.material.signalingBindingDigest,
    ...(finalDigest === undefined ? {} : { p2pBindingDigest: finalDigest }),
    candidateCount: input.candidateCount,
  });
}

export function hostCandidate(port = 44_444, address = "192.0.2.10"): CandidateDescriptor {
  return {
    foundation: "1",
    component: "rtp",
    transport: "udp",
    address,
    port,
    priority: 2_000_000_000,
    type: "host",
  };
}

export function encodeMockNoiseFrame(
  payload: Uint8Array,
  options: { readonly direction: 1 | 2; readonly sequence: number },
): Uint8Array {
  const messageLength = 12 + payload.byteLength + 16;
  const frame = Buffer.alloc(4 + messageLength);
  frame.writeUInt32BE(messageLength, 0);
  frame[4] = 1;
  frame[5] = options.direction;
  frame[6] = 0;
  frame[7] = 0;
  frame.writeBigUInt64BE(BigInt(options.sequence), 8);
  frame.set(payload, 16);
  const tag = Buffer.from(sha256Hex(payload), "hex").subarray(0, 16);
  frame.set(tag, 16 + payload.byteLength);
  return frame;
}

export function decodeMockNoiseFrame(
  frame: Uint8Array,
  expectedDirection: 1 | 2,
): { readonly payload: Uint8Array; readonly sequence: number } {
  const bytes = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
  if (bytes.byteLength < 4 + 12 + 16) throw new Error("mock noise frame too short");
  const messageLength = bytes.readUInt32BE(0);
  if (messageLength !== bytes.byteLength - 4) throw new Error("mock noise length mismatch");
  if (bytes[4] !== 1 || bytes[5] !== expectedDirection || bytes[6] !== 0 || bytes[7] !== 0) {
    throw new Error("mock noise header mismatch");
  }
  const payload = bytes.subarray(16, bytes.byteLength - 16);
  const expectedTag = Buffer.from(sha256Hex(payload), "hex").subarray(0, 16);
  if (!Buffer.from(bytes.subarray(bytes.byteLength - 16)).equals(expectedTag)) {
    throw new Error("mock noise tag mismatch");
  }
  return {
    payload,
    sequence: Number(bytes.readBigUInt64BE(8)),
  };
}

export class MockNoiseSession implements GatewayP2pNoiseSession {
  readonly #outboundDirection: 1 | 2;
  readonly #inboundDirection: 1 | 2;
  #sendSeq = 1;
  #recvSeq = 1;
  closed = false;

  constructor(outboundDirection: 1 | 2) {
    this.#outboundDirection = outboundDirection;
    this.#inboundDirection = outboundDirection === 1 ? 2 : 1;
  }

  async seal(payload: Uint8Array): Promise<Uint8Array> {
    if (this.closed) throw new Error("mock noise session closed");
    const frame = encodeMockNoiseFrame(payload, {
      direction: this.#outboundDirection,
      sequence: this.#sendSeq,
    });
    this.#sendSeq += 1;
    return frame;
  }

  async open(frame: Uint8Array): Promise<Uint8Array> {
    if (this.closed) throw new Error("mock noise session closed");
    const decoded = decodeMockNoiseFrame(frame, this.#inboundDirection);
    if (decoded.sequence !== this.#recvSeq) throw new Error("mock noise sequence mismatch");
    this.#recvSeq += 1;
    return decoded.payload;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

export class MockNoiseEngine implements GatewayP2pNoiseEngine {
  readonly starts: GatewayP2pNoiseBinding[] = [];
  readonly sessions: MockNoiseSession[] = [];
  readonly aborts: number[] = [];
  abortedStarts = 0;
  holdStart: Promise<void> | null = null;
  ignoreStartAbort = false;
  holdFinish: Promise<void> | null = null;
  failStart: Error | null = null;
  abortError: Error | null = null;

  async startResponder(input: {
    readonly binding: GatewayP2pNoiseBinding;
    readonly gatewayX25519PrivateKey: Uint8Array;
    readonly signal?: AbortSignal;
  }): Promise<GatewayP2pNoiseHandshake> {
    this.starts.push(input.binding);
    if (this.holdStart) {
      if (input.signal && !this.ignoreStartAbort) {
        await new Promise<void>((resolve, reject) => {
          if (input.signal!.aborted) {
            this.abortedStarts += 1;
            reject(new Error("noise_start_aborted"));
            return;
          }
          const onAbort = (): void => {
            this.abortedStarts += 1;
            reject(new Error("noise_start_aborted"));
          };
          input.signal!.addEventListener("abort", onAbort, { once: true });
          void this.holdStart!.then(() => {
            input.signal!.removeEventListener("abort", onAbort);
            resolve();
          });
        });
      } else {
        await this.holdStart;
      }
    }
    if (input.signal?.aborted && !this.ignoreStartAbort) {
      this.abortedStarts += 1;
      throw new Error("noise_start_aborted");
    }
    if (this.failStart) throw this.failStart;
    const session = new MockNoiseSession(2);
    this.sessions.push(session);
    let initiatorSeen = false;
    return {
      readInitiatorMessage: async (frame) => {
        if (frame.byteLength === 0) throw new Error("missing initiator");
        initiatorSeen = true;
        return new Uint8Array();
      },
      createResponderMessage: async () => {
        if (!initiatorSeen) throw new Error("initiator missing");
        return Uint8Array.of(0x52, 0x47);
      },
      finish: async (expectedDevicePublicKey) => {
        if (this.holdFinish) await this.holdFinish;
        if (expectedDevicePublicKey.byteLength !== 32) throw new Error("bad peer key");
        return {
          handshakeHash: Buffer.from(
            sha256Hex(Buffer.from(input.binding.p2pBindingDigest, "hex")),
            "hex",
          ),
          session,
          p2pBindingDigest: input.binding.p2pBindingDigest,
        };
      },
      abort: async () => {
        this.aborts.push(1);
        session.closed = true;
        if (this.abortError) throw this.abortError;
      },
    };
  }

  async close(): Promise<void> {}
}

export class ManualTimers implements GatewayP2pTimers {
  #now = 0;
  readonly entries: Array<{
    readonly at: number;
    readonly handler: () => void;
    cancelled: boolean;
  }> = [];

  get now(): number {
    return this.#now;
  }

  setTimeout(handler: () => void, delayMs: number): unknown {
    const entry = { at: this.#now + delayMs, handler, cancelled: false };
    this.entries.push(entry);
    return entry;
  }

  clearTimeout(handle: unknown): void {
    const entry = handle as { cancelled?: boolean } | undefined;
    if (entry) entry.cancelled = true;
  }

  advance(ms: number): void {
    this.#now += ms;
    for (const entry of [...this.entries].sort((a, b) => a.at - b.at)) {
      if (!entry.cancelled && entry.at <= this.#now) {
        entry.cancelled = true;
        entry.handler();
      }
    }
  }

  activeCount(): number {
    return this.entries.filter((entry) => !entry.cancelled).length;
  }
}

export class ManualDataChannel implements GatewayP2pDataChannel {
  readonly #openCallbacks: Array<() => void> = [];
  readonly #closedCallbacks: Array<() => void> = [];
  readonly #errorCallbacks: Array<(error: string) => void> = [];
  readonly #messageCallbacks: Array<(message: string | Buffer | ArrayBuffer) => void> = [];
  readonly sent: Buffer[] = [];
  readonly label: string;
  readonly protocol: string;
  openState: boolean;
  maxMessageSizeValue: number;
  sendResult = true;
  closeCalls = 0;
  closeError: Error | null = null;
  reliability: { readonly ordered: boolean; readonly reliable: boolean } | null;

  constructor(
    options: {
      label?: string;
      protocol?: string;
      open?: boolean;
      maxMessageSize?: number;
      reliability?: { readonly ordered: boolean; readonly reliable: boolean } | null;
    } = {},
  ) {
    this.label = options.label ?? "sovrel-p2p-v1";
    this.protocol = options.protocol ?? "";
    this.openState = options.open ?? false;
    this.maxMessageSizeValue = options.maxMessageSize ?? 262_144;
    this.reliability = options.reliability === undefined
      ? Object.freeze({ ordered: true, reliable: true })
      : options.reliability;
  }

  getLabel(): string {
    return this.label;
  }

  getProtocol(): string {
    return this.protocol;
  }

  isOpen(): boolean {
    return this.openState;
  }

  maxMessageSize(): number {
    return this.maxMessageSizeValue;
  }

  getReliability(): { readonly ordered: boolean; readonly reliable: boolean } | null {
    return this.reliability;
  }

  sendMessageBinary(buffer: Buffer | Uint8Array): boolean {
    if (!this.openState || !this.sendResult) return false;
    this.sent.push(Buffer.from(buffer));
    return true;
  }

  close(): void {
    this.closeCalls += 1;
    if (this.closeError) throw this.closeError;
    this.openState = false;
    this.emitClosed();
  }

  onOpen(callback: () => void): void {
    this.#openCallbacks.push(callback);
  }

  onClosed(callback: () => void): void {
    this.#closedCallbacks.push(callback);
  }

  onError(callback: (error: string) => void): void {
    this.#errorCallbacks.push(callback);
  }

  onMessage(callback: (message: string | Buffer | ArrayBuffer) => void): void {
    this.#messageCallbacks.push(callback);
  }

  emitOpen(): void {
    this.openState = true;
    for (const callback of this.#openCallbacks) callback();
  }

  emitClosed(): void {
    for (const callback of this.#closedCallbacks) callback();
  }

  emitError(error = "datachannel_error"): void {
    for (const callback of this.#errorCallbacks) callback(error);
  }

  emitMessage(message: string | Buffer | ArrayBuffer): void {
    for (const callback of this.#messageCallbacks) callback(message);
  }
}

export class ManualPeerConnection implements GatewayP2pPeerConnection {
  readonly config: GatewayP2pRtcConfig;
  readonly remoteDescriptions: Array<{ readonly sdp: string; readonly type: string }> = [];
  readonly localDescriptionTypes: string[] = [];
  readonly remoteCandidates: Array<{ readonly candidate: string; readonly mid: string }> = [];
  readonly #localDescriptionCallbacks: Array<(sdp: string, type: string) => void> = [];
  readonly #localCandidateCallbacks: Array<(candidate: string, mid: string) => void> = [];
  readonly #stateCallbacks: Array<(state: string) => void> = [];
  readonly #iceCallbacks: Array<(state: string) => void> = [];
  readonly #gatheringCallbacks: Array<(state: string) => void> = [];
  readonly #dataChannelCallbacks: Array<(channel: GatewayP2pDataChannel) => void> = [];
  answerSdp: string;
  maxMessageSizeValue = 262_144;
  closeCalls = 0;
  closeError: Error | null = null;
  localDescriptionValue: { type: string; sdp: string } | null = null;
  answerBeforeEmit: (() => void) | null = null;
  pauseAnswer = false;
  throwOnRemoteDescription: Error | null = null;

  constructor(config: GatewayP2pRtcConfig, answerSdp: string) {
    this.config = config;
    this.answerSdp = answerSdp;
  }

  setRemoteDescription(sdp: string, type: "offer"): void {
    if (this.throwOnRemoteDescription) throw this.throwOnRemoteDescription;
    this.remoteDescriptions.push({ sdp, type });
  }

  setLocalDescription(type: "answer"): void {
    this.localDescriptionTypes.push(type);
    this.answerBeforeEmit?.();
    this.localDescriptionValue = { type, sdp: this.answerSdp };
    if (this.pauseAnswer) return;
    for (const callback of this.#localDescriptionCallbacks) callback(this.answerSdp, type);
  }

  emitPendingAnswer(): void {
    const pending = this.localDescriptionValue;
    if (!pending) return;
    for (const callback of this.#localDescriptionCallbacks) callback(pending.sdp, pending.type);
  }

  localDescription(): { readonly type: string; readonly sdp: string } | null {
    return this.localDescriptionValue;
  }

  remoteDescription(): { readonly type: string; readonly sdp: string } | null {
    const last = this.remoteDescriptions.at(-1);
    return last ? { type: last.type, sdp: last.sdp } : null;
  }

  addRemoteCandidate(candidate: string, mid: string): void {
    this.remoteCandidates.push({ candidate, mid });
  }

  maxMessageSize(): number {
    return this.maxMessageSizeValue;
  }

  close(): void {
    this.closeCalls += 1;
    if (this.closeError) throw this.closeError;
  }

  onLocalDescription(callback: (sdp: string, type: string) => void): void {
    this.#localDescriptionCallbacks.push(callback);
  }

  onLocalCandidate(callback: (candidate: string, mid: string) => void): void {
    this.#localCandidateCallbacks.push(callback);
  }

  onStateChange(callback: (state: string) => void): void {
    this.#stateCallbacks.push(callback);
  }

  onIceStateChange(callback: (state: string) => void): void {
    this.#iceCallbacks.push(callback);
  }

  onGatheringStateChange(callback: (state: string) => void): void {
    this.#gatheringCallbacks.push(callback);
  }

  onDataChannel(callback: (channel: GatewayP2pDataChannel) => void): void {
    this.#dataChannelCallbacks.push(callback);
  }

  emitCandidate(candidate: string, mid = "0"): void {
    for (const callback of this.#localCandidateCallbacks) callback(candidate, mid);
  }

  emitGathering(state: string): void {
    for (const callback of this.#gatheringCallbacks) callback(state);
  }

  emitIce(state: string): void {
    for (const callback of this.#iceCallbacks) callback(state);
  }

  emitState(state: string): void {
    for (const callback of this.#stateCallbacks) callback(state);
  }

  emitDataChannel(channel: GatewayP2pDataChannel): void {
    for (const callback of this.#dataChannelCallbacks) callback(channel);
  }
}

export class ManualRuntime implements GatewayP2pRuntime {
  readonly name = "node-datachannel" as const;
  readonly version = "0.33.7" as const;
  readonly peers: ManualPeerConnection[] = [];
  cleanupCalls = 0;
  answerSdp: string;
  peerFactory: ((config: GatewayP2pRtcConfig) => ManualPeerConnection) | null = null;

  constructor(answerSdp: string) {
    this.answerSdp = answerSdp;
  }

  createPeerConnection(name: string, config: GatewayP2pRtcConfig): GatewayP2pPeerConnection {
    void name;
    const peer = this.peerFactory?.(config) ?? new ManualPeerConnection(config, this.answerSdp);
    this.peers.push(peer);
    return peer;
  }

  cleanup(): void {
    this.cleanupCalls += 1;
  }
}

export class ManualRuntimeFactory implements GatewayP2pRuntimeFactory {
  readonly runtime: ManualRuntime;

  constructor(runtime: ManualRuntime) {
    this.runtime = runtime;
  }

  create(): GatewayP2pRuntime {
    return this.runtime;
  }
}

export class ManualProtocolConnection implements GatewayP2pProtocolConnection {
  readonly auth: MobileAuthContext;
  readonly send: GatewayP2pProtocolConnectionFactoryInput["send"];
  readonly received: unknown[] = [];
  closeCalls: Array<string | undefined> = [];
  invalidateCalls = 0;
  inFlight = 0;
  outcomeUnknown = 0;
  onReceive: ((input: unknown) => Promise<void> | void) | null = null;

  constructor(input: GatewayP2pProtocolConnectionFactoryInput) {
    this.auth = input.auth;
    this.send = input.send;
  }

  async receive(input: unknown): Promise<void> {
    this.received.push(input);
    await this.onReceive?.(input);
  }

  async close(reason?: string): Promise<void> {
    this.closeCalls.push(reason);
  }

  async invalidateAuthorization(): Promise<void> {
    this.invalidateCalls += 1;
  }

  inFlightCount(): number {
    return this.inFlight;
  }

  outcomeUnknownCount(): number {
    return this.outcomeUnknown;
  }
}

export function encodeSignalSize(envelope: SignalingEnvelope): number {
  return canonicalSignalingEnvelopeBytes(envelope).byteLength;
}

