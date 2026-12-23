import crypto from "node:crypto";
import {
  encodeLengthPrefixedMessage,
  stringifyJson,
  type JsonValue,
  type ProtocolMessage,
} from "@sovrel/mobile-contracts";
import {
  FragmentReassembler,
  planFragments,
  type ReassembledMessage,
} from "@sovrel/p2p-transport";

import { GatewayP2pAdapter } from "../src/mobile/p2p/adapter.js";
import { sha256Hex, verifyCandidateTicketSignature } from "../src/mobile/p2p/binding.js";
import type {
  GatewayP2pAttemptCallbacks,
  GatewayP2pAttemptHandle,
  GatewayP2pAuthoritySnapshot,
  GatewayP2pStunServer,
  GatewayP2pWriteGate,
} from "../src/mobile/p2p/types.js";
import {
  CONNECTION_ID,
  ISSUED_AT,
  ROUTE_ID,
  ManualDataChannel,
  ManualPeerConnection,
  ManualProtocolConnection,
  ManualRuntime,
  ManualRuntimeFactory,
  ManualTimers,
  MockNoiseEngine,
  MockNoiseSession,
  makeAuthority,
  makeOffer,
  makeProjection,
  makeSdp,
  makeTicketFixture,
  waitFor,
  encodeMockNoiseFrame,
  type TicketFixture,
} from "./p2p-test-helpers.js";

export interface P2pHarnessOptions {
  readonly fixtures?: readonly TicketFixture[];
  readonly runtime?: ManualRuntime;
  readonly noise?: MockNoiseEngine;
  readonly timers?: ManualTimers;
  readonly now?: number;
  readonly randomBytes?: (size: number) => Uint8Array;
  readonly stunServers?: readonly GatewayP2pStunServer[];
  readonly stunAllowedHosts?: readonly string[];
  readonly writeGate?: GatewayP2pWriteGate;
  readonly classifyRequest?: (
    auth: import("../src/mobile/protocol/types.js").MobileAuthContext,
    method: string,
  ) => import("../src/mobile/p2p/types.js").GatewayP2pRequestSafety | null;
  readonly allowStagedRequest?: (
    auth: import("../src/mobile/protocol/types.js").MobileAuthContext,
    request: import("@sovrel/mobile-contracts").Request,
  ) => boolean;
  readonly authorizeHook?: (
    input: import("../src/mobile/p2p/types.js").GatewayP2pAuthorizationInput,
    next: () => Promise<GatewayP2pAuthoritySnapshot | null>,
  ) => Promise<GatewayP2pAuthoritySnapshot | null>;
  readonly verifyTicketHook?: (
    ticket: import("@sovrel/p2p-transport").CandidateTicket,
    canonicalBytes: Uint8Array,
    next: () => boolean,
  ) => boolean | Promise<boolean>;
}

export function createP2pHarness(options: P2pHarnessOptions = {}) {
  const fixtures = options.fixtures ? [...options.fixtures] : [makeTicketFixture()];
  const clock = { now: options.now ?? ISSUED_AT };
  const runtime = options.runtime ?? new ManualRuntime(
    makeSdp({
      type: "answer",
      iceUfrag: "answerUfrag",
      icePassword: "answerPassword12345",
      fingerprint: "CD:".repeat(31) + "CD",
    }),
  );
  const noise = options.noise ?? new MockNoiseEngine();
  const timers = options.timers ?? new ManualTimers();
  const protocols: ManualProtocolConnection[] = [];
  const authorities = new Map<string, GatewayP2pAuthoritySnapshot | null>();
  const fixtureByDevice = new Map(fixtures.map((fixture) => [fixture.ticket.deviceId, fixture]));
  for (const fixture of fixtures) {
    authorities.set(fixture.ticket.deviceId, makeAuthority(fixture));
  }
  const defaultAuthorize = async (input: import("../src/mobile/p2p/types.js").GatewayP2pAuthorizationInput) =>
    authorities.get(input.ticket.deviceId) ?? null;
  let randomCounter = 0;
  const adapter = new GatewayP2pAdapter({
    enabled: true,
    now: () => clock.now,
    randomBytes:
      options.randomBytes ??
      ((size) => {
        randomCounter += 1;
        const digest = crypto
          .createHash("sha256")
          .update(`issue-467-nonce-${randomCounter}`)
          .digest();
        return Uint8Array.from(digest.subarray(0, size));
      }),
    timers,
    runtimeFactory: new ManualRuntimeFactory(runtime),
    noiseEngine: noise,
    verifyTicket: (ticket, canonicalBytes) => {
      const fixture = fixtureByDevice.get(ticket.deviceId);
      const verified = fixture
        ? verifyCandidateTicketSignature(
            ticket,
            canonicalBytes,
            fixture.gatewayEdPublicKey,
          )
        : false;
      return options.verifyTicketHook
        ? options.verifyTicketHook(ticket, canonicalBytes, () => verified)
        : verified;
    },
    authorize: (input) =>
      options.authorizeHook
        ? options.authorizeHook(input, () => defaultAuthorize(input))
        : defaultAuthorize(input),
    createProtocolConnection: (input) => {
      const connection = new ManualProtocolConnection(input);
      protocols.push(connection);
      return connection;
    },
    classifyRequest: options.classifyRequest ?? ((_auth, method) =>
      method === "sessions.write" ? "operation" : "read"),
    gatewayX25519PrivateKey: () => Uint8Array.from(Buffer.alloc(32, 0x66)),
    ...(options.stunServers === undefined ? {} : { stunServers: options.stunServers }),
    ...(options.stunAllowedHosts === undefined
      ? {}
      : { stunAllowedHosts: options.stunAllowedHosts }),
    ...(options.writeGate === undefined ? {} : { writeGate: options.writeGate }),
    ...(options.allowStagedRequest === undefined
      ? {}
      : { allowStagedRequest: options.allowStagedRequest }),
  });

  function fixture(index = 0): TicketFixture {
    const selected = fixtures[index];
    if (!selected) throw new Error(`fixture ${index} is unavailable`);
    return selected;
  }

  function projection(index = 0, overrides: { routeId?: string; connectionId?: string } = {}) {
    const selected = fixture(index);
    return makeProjection(selected, {
      routeId: overrides.routeId ?? ROUTE_ID,
      connectionId: overrides.connectionId ?? `${CONNECTION_ID}-${index}`,
    });
  }

  async function openToDataChannel(
    index = 0,
    callbacks?: GatewayP2pAttemptCallbacks,
  ) {
    const selected = fixture(index);
    const peerStart = runtime.peers.length;
    const noiseStart = noise.starts.length;
    const protocolStart = protocols.length;
    const handle = await adapter.openAttempt({
      projection: projection(index),
      ...(callbacks === undefined ? {} : { callbacks }),
    });
    const offer = makeOffer({
      fixture: selected,
      sentAt: clock.now,
    });
    const answer = await handle.acceptOffer(offer.envelope);
    const peer = runtime.peers[peerStart];
    if (!peer) throw new Error(`PeerConnection ${peerStart} was not created`);
    const dataChannel = new ManualDataChannel();
    peer.emitDataChannel(dataChannel);
    dataChannel.emitOpen();
    return {
      handle,
      peer,
      dataChannel,
      answer,
      offer,
      noiseStart,
      protocolStart,
    };
  }

  async function authenticate(
    index = 0,
    callbacks?: GatewayP2pAttemptCallbacks,
  ) {
    const opened = await openToDataChannel(index, callbacks);
    await waitFor(
      () => noise.starts.length > opened.noiseStart,
      "Noise responder start",
    );
    opened.dataChannel.emitMessage(Buffer.from([0x01]));
    await waitFor(
      () =>
        protocols.length > opened.protocolStart &&
        opened.handle.getSnapshot().authState === "authenticated",
      "Noise authentication and protocol connection",
    );
    const protocol = protocols[opened.protocolStart]!;
    return {
      ...opened,
      protocol,
      mobileSession: new MockNoiseSession(1),
    };
  }

  function setAuthority(index: number, snapshot: GatewayP2pAuthoritySnapshot | null): void {
    authorities.set(fixture(index).ticket.deviceId, snapshot);
  }

  function clearAuthority(index: number): void {
    authorities.set(fixture(index).ticket.deviceId, null);
  }

  return {
    adapter,
    runtime,
    noise,
    timers,
    clock,
    protocols,
    fixtures,
    fixture,
    projection,
    openToDataChannel,
    authenticate,
    setAuthority,
    clearAuthority,
    authorities,
  };
}

export function mobileRequest(
  method: string,
  requestId: string,
  operationId?: string,
): ProtocolMessage {
  return {
    v: 1,
    type: "request",
    requestId,
    method,
    params: {},
    ...(operationId === undefined ? {} : { operationId }),
  };
}

export async function sendMobileLogicalMessage(
  dataChannel: ManualDataChannel,
  mobileSession: MockNoiseSession,
  message: unknown,
  messageSeq: number,
): Promise<void> {
  const json = stringifyJson(JSON.parse(JSON.stringify(message)) as JsonValue);
  const logical = encodeLengthPrefixedMessage(new TextEncoder().encode(json));
  const fragments = planFragments(
    "json",
    messageSeq,
    logical,
    sha256Hex(logical),
  );
  for (const fragment of fragments) {
    const frame = await mobileSession.seal(fragment.bytes);
    dataChannel.emitMessage(Buffer.from(frame));
  }
}

export async function decodeGatewayLogicalMessages(
  frames: readonly Buffer[],
  mobileSession: MockNoiseSession,
): Promise<ReassembledMessage[]> {
  const reassembler = new FragmentReassembler({
    verifyLogicalMessageSha256: (message, expected) =>
      sha256Hex(message) === expected,
  });
  const messages: ReassembledMessage[] = [];
  for (const frame of frames) {
    const plaintext = await mobileSession.open(frame);
    const assembled = reassembler.push(plaintext);
    if (assembled) messages.push(assembled);
  }
  return messages;
}

export function makeUnusedProtocolMessage(): ProtocolMessage {
  return {
    v: 1,
    type: "response",
    replyTo: "44444444-4444-4444-8444-444444444444",
    ok: true,
    result: { ok: true },
  };
}

