import {
  PRIMARY_TRANSPORT_PROFILE,
  P2pContractError,
  parseAnswerDescription,
  parseCandidateDescriptor,
  parseOfferDescription,
  type AnswerDescription,
  type CandidateDescriptor,
  type CandidatePolicyDescription,
  type CandidateTicket,
  type DtlsFingerprint,
  type OfferDescription,
} from "@sovrel/p2p-transport";

import { GatewayP2pError, gatewayP2pErrorFromContract } from "./errors.js";

const ICE_UFRAG = /^[A-Za-z0-9+/]{4,64}$/;
const ICE_PASSWORD = /^[A-Za-z0-9+/]{16,64}$/;
const DTLS_FINGERPRINT = /^[0-9A-F]{2}(?::[0-9A-F]{2}){31}$/;
const MAX_SDP_BYTES = 48 * 1024;
const KNOWN_CANDIDATE_EXTENSIONS = new Set([
  "generation",
  "ufrag",
  "network-cost",
  "network-id",
]);

export interface ParsedGatewayP2pSdp {
  readonly sdp: string;
  readonly iceUfrag: string;
  readonly icePassword: string;
  readonly dtlsRole: "actpass" | "active" | "passive";
  readonly dtlsFingerprints: readonly DtlsFingerprint[];
  readonly mid: string;
  readonly maxMessageSize: number;
  readonly candidates: readonly CandidateDescriptor[];
}

function invalidSdp(message = "WebRTC SDP is invalid"): never {
  throw new GatewayP2pError("p2p_offer_invalid", message);
}

function singleValue(values: readonly string[], label: string): string {
  const unique = [...new Set(values)];
  if (unique.length !== 1) invalidSdp(`${label} must appear exactly once`);
  return unique[0]!;
}

function parseInteger(value: string, min: number, max: number, label: string): number {
  if (!/^\d+$/.test(value)) invalidSdp(`${label} is invalid`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    invalidSdp(`${label} is out of range`);
  }
  return parsed;
}

export function parseCandidateLine(line: string): CandidateDescriptor {
  if (typeof line !== "string") {
    throw new GatewayP2pError("p2p_candidate_rejected", "Candidate line is invalid");
  }
  const trimmed = line.trim();
  const normalized = trimmed.startsWith("a=") ? trimmed.slice(2) : trimmed;
  if (!normalized.startsWith("candidate:")) {
    throw new GatewayP2pError("p2p_candidate_rejected", "Candidate line is invalid");
  }
  const tokens = normalized.split(/\s+/u);
  if (tokens.length < 8 || tokens[6] !== "typ") {
    throw new GatewayP2pError("p2p_candidate_rejected", "Candidate line is incomplete");
  }
  const foundation = tokens[0]!.slice("candidate:".length);
  const componentValue = parseInteger(tokens[1]!, 1, 2, "candidate component");
  const transport = tokens[2]!.toLowerCase();
  if (transport !== "udp") {
    throw new GatewayP2pError("p2p_candidate_rejected", "Only UDP candidates are allowed");
  }
  const priority = parseInteger(tokens[3]!, 0, 0x7fff_ffff, "candidate priority");
  const address = tokens[4]!;
  const port = parseInteger(tokens[5]!, 1, 65_535, "candidate port");
  const type = tokens[7]!;
  if (type !== "host" && type !== "srflx" && type !== "prflx") {
    throw new GatewayP2pError("p2p_candidate_rejected", "Candidate type is not allowed");
  }
  let relatedAddress: string | undefined;
  let relatedPort: number | undefined;
  for (let index = 8; index < tokens.length; index += 2) {
    const key = tokens[index]!;
    const value = tokens[index + 1];
    if (value === undefined) {
      throw new GatewayP2pError("p2p_candidate_rejected", "Candidate extension is incomplete");
    }
    if (key === "raddr") {
      if (relatedAddress !== undefined) {
        throw new GatewayP2pError("p2p_candidate_rejected", "Candidate related address is duplicated");
      }
      relatedAddress = value;
    } else if (key === "rport") {
      if (relatedPort !== undefined) {
        throw new GatewayP2pError("p2p_candidate_rejected", "Candidate related port is duplicated");
      }
      relatedPort = parseInteger(value, 1, 65_535, "candidate related port");
    } else if (!KNOWN_CANDIDATE_EXTENSIONS.has(key)) {
      throw new GatewayP2pError("p2p_candidate_rejected", "Unknown candidate extension");
    }
  }
  try {
    return parseCandidateDescriptor({
      foundation,
      component: componentValue === 1 ? "rtp" : "rtcp",
      transport: "udp",
      address,
      port,
      priority,
      type,
      ...(relatedAddress === undefined ? {} : { relatedAddress }),
      ...(relatedPort === undefined ? {} : { relatedPort }),
    });
  } catch (error) {
    if (error instanceof GatewayP2pError) throw error;
    if (error instanceof P2pContractError) {
      throw gatewayP2pErrorFromContract(error, "p2p_candidate_rejected");
    }
    throw new GatewayP2pError("p2p_candidate_rejected", "Candidate line is invalid");
  }
}

export function toCandidateLine(candidate: CandidateDescriptor): string {
  const component = candidate.component === "rtp" ? 1 : 2;
  const related =
    candidate.relatedAddress === undefined
      ? ""
      : ` raddr ${candidate.relatedAddress} rport ${candidate.relatedPort}`;
  return `a=candidate:${candidate.foundation} ${component} ${candidate.transport.toUpperCase()} ${candidate.priority} ${candidate.address} ${candidate.port} typ ${candidate.type}${related}`;
}

export function assertCandidateAllowed(
  candidate: CandidateDescriptor,
  ticket: CandidateTicket,
): void {
  if (candidate.transport !== "udp") {
    throw new GatewayP2pError("p2p_candidate_rejected", "Only UDP candidates are allowed");
  }
  if (candidate.type === "host") {
    if (!ticket.candidatePolicy.gatherHost) {
      throw new GatewayP2pError("p2p_candidate_rejected", "Host candidates are not allowed");
    }
    return;
  }
  if (candidate.type === "srflx") {
    if (
      !ticket.candidatePolicy.gatherSrflx ||
      !ticket.allowedIceProfiles.some(
        (profile) =>
          profile.transport === "udp" &&
          profile.stunMode === "self-hosted" &&
          profile.stunServiceId !== undefined,
      )
    ) {
      throw new GatewayP2pError(
        "p2p_candidate_rejected",
        "Server-reflexive candidates are not allowed",
      );
    }
    return;
  }
  if (
    !ticket.allowedIceProfiles.some((profile) => profile.transport === "udp")
  ) {
    throw new GatewayP2pError("p2p_candidate_rejected", "Peer-reflexive candidates are not allowed");
  }
}

export function parseGatewayP2pSdp(
  sdp: string,
  expectedType: "offer" | "answer",
): ParsedGatewayP2pSdp {
  if (
    typeof sdp !== "string" ||
    sdp.length === 0 ||
    Buffer.byteLength(sdp, "utf8") > MAX_SDP_BYTES ||
    sdp.includes("\0")
  ) {
    invalidSdp();
  }
  const lines = sdp.replace(/\r\n/g, "\n").split("\n");
  const sessionLines: string[] = [];
  const mediaSections: Array<{ readonly header: string; readonly lines: string[] }> = [];
  for (const line of lines) {
    if (line.startsWith("m=")) {
      mediaSections.push({ header: line, lines: [] });
    } else if (mediaSections.length === 0) {
      sessionLines.push(line);
    } else {
      mediaSections.at(-1)!.lines.push(line);
    }
  }
  if (mediaSections.length !== 1) invalidSdp("Exactly one application media section is required");
  const media = mediaSections[0]!;
  const mediaTokens = media.header.split(" ");
  if (
    mediaTokens[0] !== "m=application" ||
    mediaTokens[2] !== "UDP/DTLS/SCTP" ||
    mediaTokens[3] !== "webrtc-datachannel"
  ) {
    invalidSdp("Only a WebRTC DataChannel media section is allowed");
  }

  const ufrags: string[] = [];
  const passwords: string[] = [];
  const fingerprints: DtlsFingerprint[] = [];
  const setups: string[] = [];
  const mids: string[] = [];
  const sctpPorts: string[] = [];
  const maxMessageSizes: string[] = [];
  const candidates: CandidateDescriptor[] = [];
  for (const line of [...sessionLines, ...media.lines]) {
    if (!line.startsWith("a=")) continue;
    const attribute = line.slice(2);
    const separator = attribute.indexOf(":");
    const name = separator < 0 ? attribute : attribute.slice(0, separator);
    const value = separator < 0 ? "" : attribute.slice(separator + 1);
    if (name === "ice-ufrag") ufrags.push(value);
    else if (name === "ice-pwd") passwords.push(value);
    else if (name === "fingerprint") {
      const tokens = value.split(" ");
      if (tokens.length !== 2 || tokens[0] !== "sha-256" || !DTLS_FINGERPRINT.test(tokens[1]!)) {
        invalidSdp("Only a sha-256 DTLS fingerprint is allowed");
      }
      fingerprints.push({ algorithm: "sha-256", value: tokens[1]! });
    } else if (name === "setup") setups.push(value);
    else if (name === "mid") mids.push(value);
    else if (name === "sctp-port") sctpPorts.push(value);
    else if (name === "max-message-size") maxMessageSizes.push(value);
    else if (name === "candidate") candidates.push(parseCandidateLine(trimmedCandidateLine(line)));
  }

  const iceUfrag = singleValue(ufrags, "ice-ufrag");
  const icePassword = singleValue(passwords, "ice-pwd");
  if (!ICE_UFRAG.test(iceUfrag)) invalidSdp("ICE ufrag is invalid");
  if (!ICE_PASSWORD.test(icePassword)) invalidSdp("ICE password is invalid");
  const uniqueFingerprints = [...new Map(
    fingerprints.map((item) => [`${item.algorithm}:${item.value}`, item] as const),
  ).values()];
  if (uniqueFingerprints.length !== 1) invalidSdp("Exactly one DTLS fingerprint is required");
  const dtlsRole = singleValue(setups, "DTLS setup");
  if (
    (expectedType === "offer" && dtlsRole !== "actpass") ||
    (expectedType === "answer" && dtlsRole !== "active" && dtlsRole !== "passive")
  ) {
    invalidSdp("DTLS role does not match the description type");
  }
  const mid = singleValue(mids, "mid");
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(mid)) invalidSdp("mid is invalid");
  parseInteger(singleValue(sctpPorts, "sctp-port"), 1, 65_535, "sctp-port");
  const maxMessageSize = parseInteger(
    singleValue(maxMessageSizes, "max-message-size"),
    1,
    16 * 1024 * 1024,
    "max-message-size",
  );
  if (maxMessageSize < PRIMARY_TRANSPORT_PROFILE.maxMessageSize) {
    invalidSdp("Primary P2P profile requires a 262,144-byte DataChannel message limit");
  }

  return Object.freeze({
    sdp,
    iceUfrag,
    icePassword,
    dtlsRole: dtlsRole as "actpass" | "active" | "passive",
    dtlsFingerprints: Object.freeze(uniqueFingerprints.map((item) => Object.freeze({ ...item }))),
    mid,
    maxMessageSize,
    candidates: Object.freeze(candidates),
  });
}

function trimmedCandidateLine(line: string): string {
  return line.startsWith("a=") ? line.slice(2) : line;
}

export function assertDescriptionMatchesSdp(
  description: OfferDescription | AnswerDescription,
  parsed: ParsedGatewayP2pSdp,
): void {
  if (
    description.sdp !== parsed.sdp ||
    description.iceUfrag !== parsed.iceUfrag ||
    description.icePassword !== parsed.icePassword ||
    description.dtlsRole !== parsed.dtlsRole ||
    description.dtlsFingerprints.length !== parsed.dtlsFingerprints.length ||
    description.dtlsFingerprints.some(
      (fingerprint, index) =>
        fingerprint.algorithm !== parsed.dtlsFingerprints[index]?.algorithm ||
        fingerprint.value !== parsed.dtlsFingerprints[index]?.value,
    )
  ) {
    throw new GatewayP2pError(
      "p2p_binding_mismatch",
      "WebRTC description fields do not match the SDP",
    );
  }
}

export function offerDescriptionFromSdp(
  sdp: string,
  candidatePolicy: CandidatePolicyDescription,
): OfferDescription {
  const parsed = parseGatewayP2pSdp(sdp, "offer");
  return parseOfferDescription({
    descriptionType: "offer",
    sdp,
    iceUfrag: parsed.iceUfrag,
    icePassword: parsed.icePassword,
    dtlsRole: parsed.dtlsRole,
    dtlsFingerprints: parsed.dtlsFingerprints,
    candidatePolicy,
  });
}

export function answerDescriptionFromSdp(
  sdp: string,
  candidatePolicy: CandidatePolicyDescription,
): AnswerDescription {
  try {
    const parsed = parseGatewayP2pSdp(sdp, "answer");
    return parseAnswerDescription({
      descriptionType: "answer",
      sdp,
      iceUfrag: parsed.iceUfrag,
      icePassword: parsed.icePassword,
      dtlsRole: parsed.dtlsRole,
      dtlsFingerprints: parsed.dtlsFingerprints,
      candidatePolicy,
    });
  } catch (error) {
    if (error instanceof GatewayP2pError && error.code === "p2p_offer_invalid") {
      throw new GatewayP2pError("p2p_answer_invalid", "WebRTC Answer SDP is invalid", {
        cause: error,
      });
    }
    throw error;
  }
}

