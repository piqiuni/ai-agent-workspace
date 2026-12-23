import {
  assertCandidatePolicyMatchesTicket,
  parseCandidateDescriptor,
  parseCandidateTicket,
  type CandidateDescriptor,
  type CandidatePolicyDescription,
  type CandidateTicket,
} from '@sovrel/p2p-transport';
import { P2pTransportError, normalizeP2pError } from './errors';
import type { P2pRtcConfiguration, P2pSelfHostedStunServer } from './types';

const STUN_URL_PATTERN =
  /^stun:(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?):([1-9][0-9]{0,4})$/u;
const SERVICE_ID_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*){1,3}$/u;
const FORBIDDEN_ICE_SCHEME = /^(?:turn|turns|stuns):/iu;

export function normalizeTicket(input: unknown): CandidateTicket {
  try {
    return parseCandidateTicket(input);
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === 'ticket_expired' || code === 'expired') {
      throw new P2pTransportError('ticket_expired');
    }
    throw normalizeP2pError(error, 'invalid_configuration');
  }
}

export function assertTicketActive(ticket: CandidateTicket, nowMs: number): void {
  if (!Number.isFinite(nowMs) || nowMs < ticket.issuedAt || nowMs >= ticket.expiresAt) {
    throw new P2pTransportError('ticket_expired');
  }
}

function validateStunUrl(url: unknown): string {
  if (typeof url !== 'string' || url.length < 10 || url.length > 270 || url.trim() !== url) {
    throw new P2pTransportError('invalid_configuration');
  }
  if (FORBIDDEN_ICE_SCHEME.test(url)) {
    throw new P2pTransportError(url.toLowerCase().startsWith('turn') ? 'turn_forbidden' : 'public_stun_forbidden');
  }
  const match = STUN_URL_PATTERN.exec(url);
  if (!match) throw new P2pTransportError('invalid_configuration');
  const port = Number(match[1]);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new P2pTransportError('invalid_configuration');
  }
  return url;
}

function validateStunServers(
  servers: readonly P2pSelfHostedStunServer[] | undefined,
): ReadonlyMap<string, readonly string[]> {
  const output = new Map<string, readonly string[]>();
  if (servers === undefined) return output;
  if (!Array.isArray(servers) || servers.length > 4) {
    throw new P2pTransportError('invalid_configuration');
  }
  for (const server of servers) {
    if (
      typeof server !== 'object' ||
      server === null ||
      typeof server.serviceId !== 'string' ||
      !SERVICE_ID_PATTERN.test(server.serviceId) ||
      output.has(server.serviceId) ||
      !Array.isArray(server.urls) ||
      server.urls.length < 1 ||
      server.urls.length > 4
    ) {
      throw new P2pTransportError('invalid_configuration');
    }
    const urls: string[] = [];
    for (const url of server.urls) {
      const normalized = validateStunUrl(url);
      if (!urls.includes(normalized)) urls.push(normalized);
    }
    output.set(server.serviceId, Object.freeze(urls));
  }
  return output;
}

export function buildIceConfiguration(
  ticket: CandidateTicket,
  configuredServers: readonly P2pSelfHostedStunServer[] | undefined,
): P2pRtcConfiguration {
  const servers = validateStunServers(configuredServers);
  const allowedIds = new Set(
    ticket.allowedIceProfiles
      .filter(
        (profile) =>
          profile.transport === 'udp' &&
          profile.stunMode === 'self-hosted' &&
          profile.stunServiceId !== undefined,
      )
      .map((profile) => profile.stunServiceId!),
  );
  for (const serviceId of servers.keys()) {
    if (!allowedIds.has(serviceId)) {
      throw new P2pTransportError('invalid_configuration');
    }
  }
  if (ticket.candidatePolicy.gatherSrflx) {
    const hasUsableStun = [...allowedIds].some((serviceId) => (servers.get(serviceId)?.length ?? 0) > 0);
    if (!hasUsableStun) throw new P2pTransportError('stun_not_configured');
  } else if (servers.size > 0) {
    throw new P2pTransportError('invalid_configuration');
  }
  const iceServers = [...servers.values()]
    .flat()
    .map((urls) => Object.freeze({ urls }));
  return Object.freeze({
    iceServers: Object.freeze(iceServers),
    iceTransportPolicy: 'all',
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
    iceCandidatePoolSize: 0,
  });
}

export function validateCandidateForPolicy(
  input: unknown,
  ticket: CandidateTicket,
): CandidateDescriptor {
  let candidate: CandidateDescriptor;
  try {
    candidate = parseCandidateDescriptor(input);
    assertCandidatePolicyMatchesTicket(ticket.candidatePolicy, ticket);
  } catch (error) {
    throw normalizeP2pError(error, 'invalid_signaling');
  }
  const allowedTransports = new Set<string>(
    ticket.allowedIceProfiles
      .filter(
        (profile) =>
          profile.transport === 'udp' &&
          profile.turnEnabled === false &&
          profile.publicStunEnabled === false,
      )
      .map((profile) => profile.transport),
  );
  if (!allowedTransports.has(candidate.transport)) {
    throw new P2pTransportError('invalid_signaling');
  }
  if (candidate.type === 'host' && !ticket.candidatePolicy.gatherHost) {
    throw new P2pTransportError('invalid_signaling');
  }
  if (candidate.type === 'srflx') {
    const hasSelfHostedStun = ticket.allowedIceProfiles.some(
      (profile) =>
        profile.transport === candidate.transport &&
        profile.stunMode === 'self-hosted' &&
        profile.stunServiceId !== undefined,
    );
    if (!ticket.candidatePolicy.gatherSrflx || !hasSelfHostedStun) {
      throw new P2pTransportError('invalid_signaling');
    }
  }
  return candidate;
}

export function isCandidateAllowedByPolicy(
  candidate: CandidateDescriptor,
  policy: CandidatePolicyDescription,
): boolean {
  if (candidate.type === 'host') return policy.gatherHost;
  if (candidate.type === 'srflx') return policy.gatherSrflx;
  return true;
}
