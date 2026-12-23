import { parseStrictJson, type JsonObject } from "@sovrel/mobile-contracts";

import {
  parseDevicePublicBundle,
  type DevicePublicBundle,
} from "../../deviceTranscript.js";
import type { GatewayNoiseBinding } from "./noiseTransport.js";
import { SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT } from "../ssh/types.js";

const MAGIC = Buffer.from("SGP1", "ascii");
const MAX_PREAMBLE_BYTES = 4_096;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX_32 = /^[0-9a-f]{64}$/;
const ROUTE_ID = /^[A-Za-z0-9_-]{16,128}$/;

export interface DecodedGatewayNoisePreamble {
  readonly binding: GatewayNoiseBinding;
  readonly devicePublicBundle: DevicePublicBundle;
}

export function decodeGatewayNoisePreamble(
  frame: Uint8Array,
): DecodedGatewayNoisePreamble | null {
  try {
    if (
      frame.byteLength < 9 ||
      frame.byteLength > MAX_PREAMBLE_BYTES ||
      !Buffer.from(frame.subarray(0, 4)).equals(MAGIC)
    ) {
      return null;
    }
    const length =
      ((frame[4]! * 0x1000000) +
        ((frame[5]! << 16) >>> 0) +
        (frame[6]! << 8) +
        frame[7]!);
    if (length <= 0 || length !== frame.byteLength - 8) return null;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(frame.subarray(8));
    const parsed = parseStrictJson(text, { maxChars: MAX_PREAMBLE_BYTES });
    if (!isObject(parsed) || exactKeys(parsed, [
      "v",
      "gatewayId",
      "deviceId",
      "gatewayKeyEpoch",
      "deviceKeyEpoch",
      "capabilitySetDigest",
      "route",
      "bootstrapDigest",
      "connectionNonce",
      "devicePublicBundle",
    ]) === false) {
      return null;
    }
    if (parsed.v !== 1) return null;
    const gatewayId = parsed.gatewayId;
    const deviceId = parsed.deviceId;
    const gatewayKeyEpoch = parsed.gatewayKeyEpoch;
    const deviceKeyEpoch = parsed.deviceKeyEpoch;
    if (
      typeof gatewayId !== "string" ||
      !gatewayId.startsWith("gw:v1:") ||
      !UUID.test(gatewayId.slice(6)) ||
      typeof deviceId !== "string" ||
      !deviceId.startsWith("dev:v1:") ||
      !UUID.test(deviceId.slice(7)) ||
      !positiveInteger(gatewayKeyEpoch) ||
      !positiveInteger(deviceKeyEpoch) ||
      typeof parsed.capabilitySetDigest !== "string" ||
      !HEX_32.test(parsed.capabilitySetDigest) ||
      typeof parsed.bootstrapDigest !== "string" ||
      !HEX_32.test(parsed.bootstrapDigest) ||
      typeof parsed.connectionNonce !== "string" ||
      !HEX_32.test(parsed.connectionNonce) ||
      !isObject(parsed.route)
    ) {
      return null;
    }
    const route = parseRoute(parsed.route);
    if (!route) return null;
    const devicePublicBundle = parseDevicePublicBundle(parsed.devicePublicBundle);
    if (
      !devicePublicBundle ||
      devicePublicBundle.deviceId !== deviceId ||
      devicePublicBundle.keyEpoch !== deviceKeyEpoch
    ) {
      return null;
    }
    return {
      binding: {
        gatewayId,
        deviceId,
        gatewayKeyEpoch,
        deviceKeyEpoch,
        capabilitySetDigest: hexToBytes(parsed.capabilitySetDigest),
        route,
        bootstrapDigest: hexToBytes(parsed.bootstrapDigest),
        connectionNonce: hexToBytes(parsed.connectionNonce),
      },
      devicePublicBundle,
    };
  } catch {
    return null;
  }
}

function parseRoute(value: JsonObject): GatewayNoiseBinding["route"] | null {
  if (value.kind === "relay") {
    if (
      !exactKeys(value, ["kind", "routeId"]) ||
      typeof value.routeId !== "string" ||
      !ROUTE_ID.test(value.routeId)
    ) {
      return null;
    }
    return { kind: "relay", routeId: value.routeId };
  }
  if (value.kind === "ssh") {
    if (
      !exactKeys(value, [
        "kind",
        "host",
        "port",
        "username",
        "hostKeyFingerprint",
        "mobileProtocolPort",
      ]) ||
      typeof value.host !== "string" ||
      value.host.length < 1 ||
      value.host.length > 253 ||
      !/^[A-Za-z0-9.:\[\]-]+$/.test(value.host) ||
      typeof value.port !== "number" ||
      !Number.isSafeInteger(value.port) ||
      value.port < 1 ||
      value.port > 65_535 ||
      value.port === SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT ||
      typeof value.username !== "string" ||
      !/^[A-Za-z][A-Za-z0-9._-]{2,63}$/.test(value.username) ||
      typeof value.hostKeyFingerprint !== "string" ||
      !/^(?:SHA256:)?[A-Za-z0-9+/=_-]{32,128}$/.test(value.hostKeyFingerprint) ||
      typeof value.mobileProtocolPort !== "number" ||
      !Number.isSafeInteger(value.mobileProtocolPort) ||
      value.mobileProtocolPort < 1024 ||
      value.mobileProtocolPort > 65_535 ||
      value.mobileProtocolPort === SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT ||
      value.mobileProtocolPort === value.port
    ) {
      return null;
    }
    return {
      kind: "ssh",
      host: value.host,
      port: value.port,
      username: value.username,
      hostKeyFingerprint: value.hostKeyFingerprint,
      mobileProtocolPort: value.mobileProtocolPort,
    };
  }
  return null;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: JsonObject, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key));
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function hexToBytes(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, "hex"));
}
