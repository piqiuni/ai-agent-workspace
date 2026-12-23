import { createRequire } from "node:module";
import { PRIMARY_TRANSPORT_PROFILE } from "@sovrel/p2p-transport";

import { GatewayP2pError } from "./errors.js";
import type {
  GatewayP2pDataChannel,
  GatewayP2pDataChannelReliability,
  GatewayP2pPeerConnection,
  GatewayP2pRtcConfig,
  GatewayP2pRuntime,
  GatewayP2pRuntimeFactory,
} from "./types.js";

const EXPECTED_LIBDATACHANNEL_VERSION = "0.24.6";
const require = createRequire(import.meta.url);

interface RawDataChannel {
  getLabel(): string;
  getProtocol(): string;
  isOpen(): boolean;
  maxMessageSize(): number;
  sendMessageBinary(buffer: Buffer | Uint8Array): boolean;
  close(): void;
  onOpen(callback: () => void): void;
  onClosed(callback: () => void): void;
  onError(callback: (error: string) => void): void;
  onMessage(callback: (message: string | Buffer | ArrayBuffer) => void): void;
}

interface RawPeerConnection {
  setRemoteDescription(sdp: string, type: "offer"): void;
  setLocalDescription(type: "answer"): void;
  localDescription(): { readonly type: string; readonly sdp: string } | null;
  remoteDescription(): { readonly type: string; readonly sdp: string } | null;
  addRemoteCandidate(candidate: string, mid: string): void;
  maxMessageSize(): number;
  close(): void;
  onLocalDescription(callback: (sdp: string, type: string) => void): void;
  onLocalCandidate(callback: (candidate: string, mid: string) => void): void;
  onStateChange(callback: (state: string) => void): void;
  onIceStateChange(callback: (state: string) => void): void;
  onGatheringStateChange(callback: (state: string) => void): void;
  onDataChannel(callback: (channel: RawDataChannel) => void): void;
}

interface NodeDataChannelModule {
  readonly PeerConnection: new (name: string, config: GatewayP2pRtcConfig) => RawPeerConnection;
  getLibraryVersion(): string;
  cleanup(): void;
}

let cachedModule: NodeDataChannelModule | null | undefined;

function loadNodeDataChannelModule(): NodeDataChannelModule {
  if (cachedModule !== undefined) {
    if (cachedModule === null) {
      throw new GatewayP2pError(
        "p2p_runtime_unavailable",
        "node-datachannel is unavailable on this platform",
      );
    }
    return cachedModule;
  }
  try {
    const candidate = require("node-datachannel") as Partial<NodeDataChannelModule>;
    if (
      typeof candidate.PeerConnection !== "function" ||
      typeof candidate.getLibraryVersion !== "function" ||
      typeof candidate.cleanup !== "function"
    ) {
      throw new Error("node-datachannel export shape is invalid");
    }
    if (candidate.getLibraryVersion() !== EXPECTED_LIBDATACHANNEL_VERSION) {
      throw new Error("node-datachannel native library version mismatch");
    }
    cachedModule = candidate as NodeDataChannelModule;
    return cachedModule;
  } catch (error) {
    cachedModule = null;
    throw new GatewayP2pError(
      "p2p_runtime_unavailable",
      "node-datachannel 0.33.7 / libdatachannel 0.24.6 is unavailable",
      { cause: error },
    );
  }
}

export function verifyNodeDataChannelReliability(
  channel: GatewayP2pDataChannel,
): GatewayP2pDataChannelReliability | null {
  try {
    if (
      channel.getLabel() !== PRIMARY_TRANSPORT_PROFILE.dataChannelLabel ||
      channel.getProtocol() !== "" ||
      channel.maxMessageSize() < PRIMARY_TRANSPORT_PROFILE.maxMessageSize
    ) {
      return null;
    }
    // node-datachannel@0.33.7 does not expose remote DCEP flags. The pinned
    // adapter attests only the fixed profile after structural validation;
    // Noise direction/sequence checks still fail closed on reorder or gaps.
    return Object.freeze({ ordered: true, reliable: true });
  } catch {
    return null;
  }
}

function adaptDataChannel(raw: RawDataChannel): GatewayP2pDataChannel {
  const channel: GatewayP2pDataChannel = {
    getLabel: () => raw.getLabel(),
    getProtocol: () => raw.getProtocol(),
    isOpen: () => raw.isOpen(),
    maxMessageSize: () => raw.maxMessageSize(),
    getReliability: () => verifyNodeDataChannelReliability(channel),
    sendMessageBinary: (buffer) => raw.sendMessageBinary(buffer),
    close: () => raw.close(),
    onOpen: (callback) => raw.onOpen(callback),
    onClosed: (callback) => raw.onClosed(callback),
    onError: (callback) => raw.onError(callback),
    onMessage: (callback) => raw.onMessage(callback),
  };
  return channel;
}

function adaptPeerConnection(raw: RawPeerConnection): GatewayP2pPeerConnection {
  return {
    setRemoteDescription: (sdp, type) => raw.setRemoteDescription(sdp, type),
    setLocalDescription: (type) => raw.setLocalDescription(type),
    localDescription: () => raw.localDescription(),
    remoteDescription: () => raw.remoteDescription(),
    addRemoteCandidate: (candidate, mid) => raw.addRemoteCandidate(candidate, mid),
    maxMessageSize: () => raw.maxMessageSize(),
    close: () => raw.close(),
    onLocalDescription: (callback) => raw.onLocalDescription(callback),
    onLocalCandidate: (callback) => raw.onLocalCandidate(callback),
    onStateChange: (callback) => raw.onStateChange(callback),
    onIceStateChange: (callback) => raw.onIceStateChange(callback),
    onGatheringStateChange: (callback) => raw.onGatheringStateChange(callback),
    onDataChannel: (callback) =>
      raw.onDataChannel((channel) => callback(adaptDataChannel(channel))),
  };
}

export function createNodeDataChannelRuntime(): GatewayP2pRuntime {
  const module = loadNodeDataChannelModule();
  let cleaned = false;
  return Object.freeze({
    name: "node-datachannel" as const,
    version: "0.33.7" as const,
    createPeerConnection(name: string, config: GatewayP2pRtcConfig): GatewayP2pPeerConnection {
      if (cleaned) {
        throw new GatewayP2pError(
          "p2p_runtime_unavailable",
          "node-datachannel runtime was already cleaned up",
        );
      }
      return adaptPeerConnection(new module.PeerConnection(name, config));
    },
    cleanup(): void {
      if (cleaned) return;
      cleaned = true;
      module.cleanup();
    },
  });
}

export function createLazyNodeDataChannelRuntimeFactory(): GatewayP2pRuntimeFactory {
  return Object.freeze({
    create(): GatewayP2pRuntime {
      return createNodeDataChannelRuntime();
    },
  });
}

