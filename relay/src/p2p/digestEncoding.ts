import { createHash } from "node:crypto";

export const SESSION_SCOPE_DIGEST_DOMAIN = "sovrel-p2p-session-scope-v1\0";
export const SIGNALING_BINDING_DIGEST_DOMAIN =
  "sovrel-p2p-signaling-binding-v1\0";
export const FINAL_BINDING_DIGEST_DOMAIN = "sovrel-p2p-final-binding-v1\0";
export const OFFER_DIGEST_DOMAIN = "sovrel-p2p-offer-v1\0";
export const ANSWER_DIGEST_DOMAIN = "sovrel-p2p-answer-v1\0";
export const CANDIDATE_ENVELOPE_DIGEST_DOMAIN =
  "sovrel-p2p-candidate-envelope-v1\0";
export const COMMIT_TOKEN_DIGEST_DOMAIN = "sovrel-p2p-commit-token-v1\0";

export type CanonicalValue =
  | string
  | number
  | boolean
  | Uint8Array
  | readonly CanonicalValue[];

export interface DigestDescription {
  readonly descriptionType: "offer" | "answer";
  readonly sdp: string;
  readonly iceUfrag: string;
  readonly icePassword: string;
  readonly dtlsRole: "actpass" | "active" | "passive";
  readonly dtlsFingerprints: readonly {
    readonly algorithm: "sha-256";
    readonly value: string;
  }[];
  readonly candidatePolicy: {
    readonly gatherHost: boolean;
    readonly gatherSrflx: boolean;
    readonly gatherRelay: false;
    readonly trickle: true;
    readonly maxCandidatesPerEnd: number;
  };
}

export interface SessionScopeDigestInput {
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly gatewayKeyEpoch: number;
  readonly deviceKeyEpoch: number;
  readonly grantRevision: number;
  readonly capabilitySetDigest: string;
  readonly p2pPolicyRevision: number;
  readonly killGeneration: number;
  readonly routeGeneration: number;
  readonly p2pSessionId: string;
  readonly candidateTicketDigest: string;
  readonly bootstrapDigest: string;
  readonly connectionNonce: string;
}

export interface CandidateDigestInput {
  readonly v: 1;
  readonly p2pSessionId: string;
  readonly senderRole: "mobile" | "gateway";
  readonly sessionScopeDigest: string;
  readonly signalingBindingDigest: string;
  readonly p2pBindingDigest?: string;
  readonly candidateIndex: number;
  readonly candidate: {
    readonly foundation: string;
    readonly component: string;
    readonly transport: string;
    readonly address: string;
    readonly port: number;
    readonly priority: number;
    readonly type: string;
    readonly relatedAddress?: string;
    readonly relatedPort?: number;
  };
}

export interface CommitTokenDigestInput {
  readonly p2pSessionId: string;
  readonly connectionEpoch: number;
  readonly routeGeneration: number;
  readonly p2pBindingDigest: string;
  readonly writeFenceGeneration: number;
}

function u32(value: number): Buffer {
  const output = Buffer.allocUnsafe(4);
  output.writeUInt32BE(value);
  return output;
}

function u64(value: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("canonical integer must be a non-negative safe integer");
  }
  const output = Buffer.allocUnsafe(8);
  output.writeBigUInt64BE(BigInt(value));
  return output;
}

function encodeValue(value: CanonicalValue): Buffer {
  if (typeof value === "string") return Buffer.from(value, "utf8");
  if (typeof value === "boolean") return Buffer.from([value ? 1 : 0]);
  if (typeof value === "number") return u64(value);
  if (value instanceof Uint8Array) return Buffer.from(value);
  const items = value.map((item) => lengthPrefix(item));
  return Buffer.concat([u32(value.length), ...items]);
}

function lengthPrefix(value: CanonicalValue): Buffer {
  const encoded = encodeValue(value);
  return Buffer.concat([u32(encoded.byteLength), encoded]);
}

export function encodeDomainFields(
  domain: string,
  fields: readonly CanonicalValue[],
): Buffer {
  return Buffer.concat([
    Buffer.from(domain, "utf8"),
    ...fields.map((field) => lengthPrefix(field)),
  ]);
}

function digestHex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function rawDigest(value: string): Buffer {
  if (!/^[a-f0-9]{64}$/.test(value)) throw new TypeError("expected lowercase SHA-256 hex");
  return Buffer.from(value, "hex");
}

function descriptionFields(description: DigestDescription): readonly CanonicalValue[] {
  return [
    description.descriptionType,
    description.sdp,
    description.iceUfrag,
    description.icePassword,
    description.dtlsRole,
    description.dtlsFingerprints.map((item) => [item.algorithm, item.value]),
    [
      description.candidatePolicy.gatherHost,
      description.candidatePolicy.gatherSrflx,
      description.candidatePolicy.gatherRelay,
      description.candidatePolicy.trickle,
      description.candidatePolicy.maxCandidatesPerEnd,
    ],
  ];
}

export function sha256Hex(bytes: Buffer | Uint8Array | string): string {
  return digestHex(
    typeof bytes === "string" ? Buffer.from(bytes, "utf8") : Buffer.from(bytes),
  );
}

export function deriveSignalingBindingDigest(
  sessionScopeDigest: string,
  offerDigest: string,
): string {
  return digestHex(
    Buffer.concat([
      Buffer.from(SIGNALING_BINDING_DIGEST_DOMAIN, "utf8"),
      rawDigest(sessionScopeDigest),
      rawDigest(offerDigest),
    ]),
  );
}

export function deriveFinalBindingDigest(
  sessionScopeDigest: string,
  offerDigest: string,
  answerDigest: string,
  transportProfileDigest: string,
): string {
  return digestHex(
    Buffer.concat([
      Buffer.from(FINAL_BINDING_DIGEST_DOMAIN, "utf8"),
      rawDigest(sessionScopeDigest),
      rawDigest(offerDigest),
      rawDigest(answerDigest),
      rawDigest(transportProfileDigest),
    ]),
  );
}

export function deriveSessionScopeDigest(scope: SessionScopeDigestInput): string {
  return digestHex(
    encodeDomainFields(SESSION_SCOPE_DIGEST_DOMAIN, [
      "p2p-binding-v1",
      "mobile-protocol-v1",
      "p2p-transport-v1",
      scope.gatewayId,
      scope.deviceId,
      scope.gatewayKeyEpoch,
      scope.deviceKeyEpoch,
      scope.grantRevision,
      rawDigest(scope.capabilitySetDigest),
      scope.p2pPolicyRevision,
      scope.killGeneration,
      scope.routeGeneration,
      scope.p2pSessionId,
      rawDigest(scope.candidateTicketDigest),
      rawDigest(scope.bootstrapDigest),
      rawDigest(scope.connectionNonce),
    ]),
  );
}

export function deriveOfferDigest(description: DigestDescription): string {
  return digestHex(
    encodeDomainFields(OFFER_DIGEST_DOMAIN, descriptionFields(description)),
  );
}

export function deriveAnswerDigest(description: DigestDescription): string {
  return digestHex(
    encodeDomainFields(ANSWER_DIGEST_DOMAIN, descriptionFields(description)),
  );
}

export function deriveCandidateEnvelopeDigest(envelope: CandidateDigestInput): string {
  const candidate = envelope.candidate;
  const hasFinal = envelope.p2pBindingDigest !== undefined;
  const hasRelatedAddress = candidate.relatedAddress !== undefined;
  const hasRelatedPort = candidate.relatedPort !== undefined;
  return digestHex(
    encodeDomainFields(CANDIDATE_ENVELOPE_DIGEST_DOMAIN, [
      envelope.v,
      envelope.p2pSessionId,
      envelope.senderRole,
      rawDigest(envelope.sessionScopeDigest),
      rawDigest(envelope.signalingBindingDigest),
      hasFinal,
      ...(hasFinal ? [rawDigest(envelope.p2pBindingDigest!)] : []),
      envelope.candidateIndex,
      candidate.foundation,
      candidate.component,
      candidate.transport,
      candidate.address,
      candidate.port,
      candidate.priority,
      candidate.type,
      hasRelatedAddress,
      hasRelatedAddress ? (candidate.relatedAddress ?? "") : "",
      hasRelatedPort,
      hasRelatedPort ? (candidate.relatedPort ?? 0) : 0,
    ]),
  );
}

export function deriveCommitTokenDigest(input: CommitTokenDigestInput): string {
  return digestHex(
    encodeDomainFields(COMMIT_TOKEN_DIGEST_DOMAIN, [
      input.p2pSessionId,
      input.connectionEpoch,
      input.routeGeneration,
      rawDigest(input.p2pBindingDigest),
      input.writeFenceGeneration,
    ]),
  );
}

function canonicalJsonValue(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("canonical JSON requires safe integers");
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonValue(item)).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort()
      .map((key) => {
        const child = record[key];
        if (child === undefined) throw new TypeError("undefined is not canonical JSON");
        return `${JSON.stringify(key)}:${canonicalJsonValue(child)}`;
      });
    return `{${entries.join(",")}}`;
  }
  throw new TypeError("value is not canonical JSON");
}

export function canonicalJsonBytes(value: unknown): Buffer {
  return Buffer.from(canonicalJsonValue(value), "utf8");
}
