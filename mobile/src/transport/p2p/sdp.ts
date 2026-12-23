import {
  MAX_WEBRTC_DESCRIPTION_BYTES,
  parseAnswerDescription,
  parseCandidateDescriptor,
  parseOfferDescription,
  type AnswerDescription,
  type CandidateDescriptor,
  type CandidatePolicyDescription,
  type DtlsFingerprint,
  type OfferDescription,
} from '@sovrel/p2p-transport';
import { P2pTransportError, normalizeP2pError } from './errors';

const DATA_CHANNEL_MEDIA =
  /^m=application ([1-9][0-9]{0,4}) UDP\/DTLS\/SCTP webrtc-datachannel$/iu;
const UFRAG_PATTERN = /^[A-Za-z0-9+/]{4,64}$/u;
const PASSWORD_PATTERN = /^[A-Za-z0-9+/]{16,64}$/u;
const FINGERPRINT_PATTERN = /^([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){31})$/u;
const MID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;
const MAX_SDP_LINES = 256;
const MAX_SDP_MAX_MESSAGE_SIZE = 16 * 1024 * 1024;

export interface ParsedDataOnlySdp {
  readonly ufrag: string;
  readonly password: string;
  readonly setup: string;
  readonly fingerprints: readonly DtlsFingerprint[];
  readonly maxMessageSize: number;
  readonly mid: string;
}

function fail(code: 'invalid_signaling' | 'invalid_configuration' = 'invalid_signaling'): never {
  throw new P2pTransportError(code);
}

function normalizedLines(sdp: string): string[] {
  if (
    typeof sdp !== 'string' ||
    sdp.length < 1 ||
    sdp.length > MAX_WEBRTC_DESCRIPTION_BYTES ||
    sdp.includes('\0')
  ) {
    fail();
  }
  const normalized = sdp.replaceAll('\r\n', '\n');
  if (normalized.includes('\r')) fail();
  const lines = normalized.split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (lines.length < 2 || lines.length > MAX_SDP_LINES || lines[0] !== 'v=0') fail();
  return lines;
}

function readSingleAttribute(
  lines: readonly string[],
  prefix: string,
  maximum: number,
): string | null {
  let value: string | null = null;
  for (const line of lines) {
    if (!line.startsWith(prefix)) continue;
    const current = line.slice(prefix.length).trim();
    if (current.length < 1 || current.length > maximum || /[\u0000-\u001f\u007f]/u.test(current)) {
      fail();
    }
    if (value !== null && value !== current) fail();
    value = current;
  }
  return value;
}

function parseFingerprints(lines: readonly string[]): readonly DtlsFingerprint[] {
  const values: DtlsFingerprint[] = [];
  for (const line of lines) {
    if (!line.startsWith('a=fingerprint:')) continue;
    const [algorithmRaw, valueRaw, ...rest] = line.slice('a=fingerprint:'.length).trim().split(/\s+/u);
    if (algorithmRaw === undefined || valueRaw === undefined || rest.length > 0) fail();
    if (algorithmRaw.toLowerCase() !== 'sha-256') fail();
    const match = FINGERPRINT_PATTERN.exec(valueRaw);
    if (!match) fail();
    const fingerprint = Object.freeze({
      algorithm: 'sha-256' as const,
      value: match[1]!.toUpperCase(),
    });
    if (!values.some((entry) => entry.value === fingerprint.value)) values.push(fingerprint);
  }
  if (values.length < 1 || values.length > 4) fail();
  return Object.freeze(values);
}

function parseMaxMessageSize(lines: readonly string[]): number {
  let value: number | null = null;
  for (const line of lines) {
    if (!line.startsWith('a=max-message-size:')) continue;
    const raw = line.slice('a=max-message-size:'.length).trim();
    if (!/^[1-9][0-9]{0,8}$/u.test(raw)) fail();
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed > MAX_SDP_MAX_MESSAGE_SIZE) fail();
    if (value !== null && value !== parsed) fail();
    value = parsed;
  }
  if (value === null) fail();
  return value;
}

export function parseDataOnlySdp(
  sdp: string,
  expectedType: 'offer' | 'answer',
): ParsedDataOnlySdp {
  const lines = normalizedLines(sdp);
  const media = lines.filter((line) => line.startsWith('m='));
  if (media.length !== 1 || !DATA_CHANNEL_MEDIA.test(media[0]!)) fail();
  for (const line of lines) {
    if (line.startsWith('a=candidate:') || line === 'a=end-of-candidates') fail();
    if (/^m=(?:audio|video)\b/iu.test(line)) fail();
  }
  const ufrag = readSingleAttribute(lines, 'a=ice-ufrag:', 64);
  const password = readSingleAttribute(lines, 'a=ice-pwd:', 64);
  const setup = readSingleAttribute(lines, 'a=setup:', 16);
  const mid = readSingleAttribute(lines, 'a=mid:', 64) ?? '0';
  if (
    ufrag === null ||
    password === null ||
    setup === null ||
    !UFRAG_PATTERN.test(ufrag) ||
    !PASSWORD_PATTERN.test(password) ||
    !MID_PATTERN.test(mid)
  ) {
    fail();
  }
  if (
    (expectedType === 'offer' && setup !== 'actpass') ||
    (expectedType === 'answer' && setup !== 'active' && setup !== 'passive')
  ) {
    fail();
  }
  return Object.freeze({
    ufrag,
    password,
    setup,
    fingerprints: parseFingerprints(lines),
    maxMessageSize: parseMaxMessageSize(lines),
    mid,
  });
}

export function canonicalizeLocalOfferSdp(rawSdp: string): string {
  if (typeof rawSdp !== 'string' || rawSdp.length < 1 || rawSdp.length > MAX_WEBRTC_DESCRIPTION_BYTES) {
    fail('invalid_configuration');
  }
  const lines = normalizedLines(rawSdp)
    .filter((line) => !line.startsWith('a=candidate:') && line !== 'a=end-of-candidates')
    .filter((line) => line !== '');
  return `${lines.join('\r\n')}\r\n`;
}

export function buildOfferDescriptionFromSdp(
  sdp: string,
  candidatePolicy: CandidatePolicyDescription,
): OfferDescription {
  try {
    const parsed = parseDataOnlySdp(sdp, 'offer');
    return parseOfferDescription({
      descriptionType: 'offer',
      sdp,
      iceUfrag: parsed.ufrag,
      icePassword: parsed.password,
      dtlsRole: parsed.setup,
      dtlsFingerprints: parsed.fingerprints,
      candidatePolicy,
    });
  } catch (error) {
    throw error instanceof P2pTransportError
      ? error
      : normalizeP2pError(error, 'invalid_configuration');
  }
}

export function buildAnswerDescriptionFromSdp(
  sdp: string,
  candidatePolicy: CandidatePolicyDescription,
): AnswerDescription {
  try {
    const parsed = parseDataOnlySdp(sdp, 'answer');
    return parseAnswerDescription({
      descriptionType: 'answer',
      sdp,
      iceUfrag: parsed.ufrag,
      icePassword: parsed.password,
      dtlsRole: parsed.setup,
      dtlsFingerprints: parsed.fingerprints,
      candidatePolicy,
    });
  } catch (error) {
    throw error instanceof P2pTransportError
      ? error
      : normalizeP2pError(error, 'invalid_signaling');
  }
}

export function validateAnswerDescription(
  input: unknown,
  expectedPolicy: CandidatePolicyDescription,
): Readonly<{ answer: AnswerDescription; sdp: ParsedDataOnlySdp }> {
  let answer: AnswerDescription;
  try {
    answer = parseAnswerDescription(input);
  } catch (error) {
    throw normalizeP2pError(error, 'invalid_signaling');
  }
  const policy = answer.candidatePolicy;
  if (
    policy.gatherHost !== expectedPolicy.gatherHost ||
    policy.gatherSrflx !== expectedPolicy.gatherSrflx ||
    policy.gatherRelay !== expectedPolicy.gatherRelay ||
    policy.trickle !== expectedPolicy.trickle ||
    policy.maxCandidatesPerEnd !== expectedPolicy.maxCandidatesPerEnd
  ) {
    throw new P2pTransportError('invalid_signaling');
  }
  const sdp = parseDataOnlySdp(answer.sdp, 'answer');
  if (
    sdp.ufrag !== answer.iceUfrag ||
    sdp.password !== answer.icePassword ||
    sdp.setup !== answer.dtlsRole ||
    sdp.fingerprints.length !== answer.dtlsFingerprints.length ||
    sdp.fingerprints.some((entry, index) => entry.value !== answer.dtlsFingerprints[index]?.value)
  ) {
    throw new P2pTransportError('invalid_signaling');
  }
  return Object.freeze({ answer, sdp });
}

export function parseCandidateString(candidateLine: string): CandidateDescriptor {
  if (typeof candidateLine !== 'string' || candidateLine.length < 20 || candidateLine.length > 1024) {
    fail();
  }
  const stripped = candidateLine
    .trim()
    .replace(/^a=/u, '')
    .replace(/^candidate:/u, '');
  const tokens = stripped.split(/\s+/u).filter(Boolean);
  if (tokens.length < 8 || tokens[6] !== 'typ') fail();
  const foundation = tokens[0]!;
  const componentRaw = tokens[1]!;
  const transportRaw = tokens[2]!.toLowerCase();
  const priorityRaw = tokens[3]!;
  const address = tokens[4]!;
  const portRaw = tokens[5]!;
  const type = tokens[7]!;
  if (componentRaw !== '1' && componentRaw !== '2') fail();
  if (transportRaw !== 'udp' && transportRaw !== 'tcp') fail();
  if (type === 'relay') throw new P2pTransportError('turn_forbidden');
  if (type !== 'host' && type !== 'srflx' && type !== 'prflx') fail();
  if (!/^[0-9]{1,10}$/u.test(priorityRaw) || !/^[1-9][0-9]{0,4}$/u.test(portRaw)) fail();
  let relatedAddress: string | undefined;
  let relatedPort: number | undefined;
  for (let index = 8; index < tokens.length; index += 2) {
    const key = tokens[index];
    const value = tokens[index + 1];
    if (key === undefined || value === undefined) fail();
    if (key === 'raddr') {
      if (relatedAddress !== undefined) fail();
      relatedAddress = value;
    } else if (key === 'rport') {
      if (relatedPort !== undefined || !/^[1-9][0-9]{0,4}$/u.test(value)) fail();
      relatedPort = Number(value);
    }
  }
  try {
    return parseCandidateDescriptor({
      foundation,
      component: componentRaw === '1' ? 'rtp' : 'rtcp',
      transport: transportRaw,
      address,
      port: Number(portRaw),
      priority: Number(priorityRaw),
      type,
      ...(relatedAddress === undefined ? {} : { relatedAddress }),
      ...(relatedPort === undefined ? {} : { relatedPort }),
    });
  } catch (error) {
    throw normalizeP2pError(error, 'invalid_signaling');
  }
}

export function toWebRtcCandidateInit(
  candidate: CandidateDescriptor,
  mid = '0',
): Readonly<{ candidate: string; sdpMid: string; sdpMLineIndex: number }> {
  const component = candidate.component === 'rtp' ? 1 : 2;
  const related =
    candidate.relatedAddress === undefined
      ? ''
      : ` raddr ${candidate.relatedAddress} rport ${candidate.relatedPort}`;
  return Object.freeze({
    candidate:
      `candidate:${candidate.foundation} ${component} ${candidate.transport} ` +
      `${candidate.priority} ${candidate.address} ${candidate.port} typ ${candidate.type}${related}`,
    sdpMid: mid,
    sdpMLineIndex: 0,
  });
}

export function candidateDescriptorKey(candidate: CandidateDescriptor): string {
  return [
    candidate.foundation,
    candidate.component,
    candidate.transport,
    candidate.address,
    candidate.port,
    candidate.priority,
    candidate.type,
    candidate.relatedAddress ?? '',
    candidate.relatedPort ?? '',
  ].join('|');
}
