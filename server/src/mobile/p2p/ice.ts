import {
  PRIMARY_TRANSPORT_PROFILE,
  type CandidateTicket,
} from "@sovrel/p2p-transport";

import { GatewayP2pError } from "./errors.js";
import type {
  GatewayP2pRtcConfig,
  GatewayP2pStunServer,
} from "./types.js";

const SERVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const STUN_URL =
  /^stun:(?:\[([0-9A-Fa-f:.]+)\]|([A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?))(?::(\d{1,5}))?$/;
const ALLOWED_HOST = /^[A-Za-z0-9][A-Za-z0-9.:_-]{0,252}$/;

export function validateGatewayP2pStunServers(
  input: readonly GatewayP2pStunServer[] | undefined,
  allowedHostsInput: readonly string[] | undefined,
): readonly GatewayP2pStunServer[] {
  if (input === undefined) return Object.freeze([]);
  if (!Array.isArray(input) || input.length > 4) {
    throw new GatewayP2pError("p2p_invalid_request", "STUN server configuration is invalid");
  }
  const serviceIds = new Set<string>();
  const urls = new Set<string>();
  const allowedHosts = normalizeAllowedHosts(allowedHostsInput);
  const servers: GatewayP2pStunServer[] = [];
  for (const server of input) {
    if (
      typeof server !== "object" ||
      server === null ||
      typeof server.serviceId !== "string" ||
      !SERVICE_ID.test(server.serviceId) ||
      serviceIds.has(server.serviceId) ||
      !Array.isArray(server.urls) ||
      server.urls.length < 1 ||
      server.urls.length > 4
    ) {
      throw new GatewayP2pError("p2p_invalid_request", "STUN server configuration is invalid");
    }
    serviceIds.add(server.serviceId);
    const cleanUrls: string[] = [];
    for (const raw of server.urls) {
      if (typeof raw !== "string" || raw.length > 256 || !STUN_URL.test(raw)) {
        throw new GatewayP2pError(
          "p2p_policy_disallowed",
          "Only explicitly configured self-hosted stun: URLs are allowed",
        );
      }
      const match = STUN_URL.exec(raw);
      const host = (match?.[1] ?? match?.[2] ?? "").replace(/^\[|\]$/g, "").toLowerCase();
      if (!host || !allowedHosts.has(host)) {
        throw new GatewayP2pError(
          "p2p_policy_disallowed",
          "Self-hosted STUN host is not in the configured allowlist",
        );
      }
      if (match?.[3] !== undefined) {
        const port = Number(match[3]);
        if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
          throw new GatewayP2pError("p2p_invalid_request", "STUN port is invalid");
        }
      }
      if (urls.has(raw)) {
        throw new GatewayP2pError("p2p_invalid_request", "STUN URL is duplicated");
      }
      urls.add(raw);
      cleanUrls.push(raw);
    }
    servers.push(Object.freeze({
      serviceId: server.serviceId,
      urls: Object.freeze(cleanUrls),
    }));
  }
  return Object.freeze(servers);
}

export function resolveGatewayP2pRtcConfig(
  ticket: CandidateTicket,
  configuredStunServers: readonly GatewayP2pStunServer[] | undefined,
  allowedStunHosts: readonly string[] | undefined,
): GatewayP2pRtcConfig {
  if (
    ticket.candidatePolicy.gatherRelay ||
    ticket.allowedIceProfiles.some(
      (profile) =>
        profile.transport !== "udp" ||
        profile.turnEnabled !== false ||
        profile.publicStunEnabled !== false,
    )
  ) {
    throw new GatewayP2pError(
      "p2p_policy_disallowed",
      "P2P v1 only permits UDP host candidates and explicitly configured self-hosted STUN",
    );
  }

  const servers = validateGatewayP2pStunServers(configuredStunServers, allowedStunHosts);
  const iceServers: string[] = [];
  if (ticket.candidatePolicy.gatherSrflx) {
    const allowedStunServices = new Set(
      ticket.allowedIceProfiles
        .filter(
          (profile) =>
            profile.stunMode === "self-hosted" &&
            profile.stunServiceId !== undefined,
        )
        .map((profile) => profile.stunServiceId as string),
    );
    const selected = servers.filter((server) => allowedStunServices.has(server.serviceId));
    if (selected.length === 0) {
      throw new GatewayP2pError(
        "p2p_policy_disallowed",
        "The signed ticket requires a configured self-hosted STUN service",
      );
    }
    for (const server of selected) iceServers.push(...server.urls);
  }

  return Object.freeze({
    iceServers: Object.freeze(iceServers),
    enableIceTcp: false as const,
    disableAutoNegotiation: true as const,
    forceMediaTransport: false as const,
    iceTransportPolicy: "all" as const,
    maxMessageSize: PRIMARY_TRANSPORT_PROFILE.maxMessageSize,
    disableFingerprintVerification: false as const,
    disableAutoGathering: false as const,
  });
}

function normalizeAllowedHosts(input: readonly string[] | undefined): Set<string> {
  if (input === undefined) return new Set();
  if (!Array.isArray(input) || input.length > 16) {
    throw new GatewayP2pError("p2p_policy_disallowed", "STUN host allowlist is invalid");
  }
  const hosts = new Set<string>();
  for (const raw of input) {
    const host = typeof raw === "string"
      ? raw.replace(/^\[|\]$/g, "").toLowerCase()
      : "";
    if (!host || !ALLOWED_HOST.test(host) || host.includes("*")) {
      throw new GatewayP2pError("p2p_policy_disallowed", "STUN host allowlist entry is invalid");
    }
    hosts.add(host);
  }
  return hosts;
}

