import {
  PRIMARY_TRANSPORT_PROFILE,
  type P2pBindingMaterial,
  type ReassembledMessage,
} from "@sovrel/p2p-transport";

import {
  GatewayP2pError,
  normalizeGatewayP2pError,
} from "./errors.js";
import { GatewayP2pNoiseChannel } from "./frameBridge.js";
import { scheduleGatewayP2pTimeout } from "./timers.js";
import type {
  GatewayP2pAttemptPhase,
  GatewayP2pAuthState,
  GatewayP2pAuthoritySnapshot,
  GatewayP2pDataChannel,
  GatewayP2pDataChannelState,
  GatewayP2pIceState,
  GatewayP2pNoiseBinding,
  GatewayP2pNoiseEngine,
  GatewayP2pNoiseSession,
  GatewayP2pPeerConnection,
  GatewayP2pRtcConfig,
  GatewayP2pRuntime,
  GatewayP2pTimers,
} from "./types.js";

const OFFER_ACCEPT_TIMEOUT_MS = 15_000;

export interface GatewayP2pPeerStateUpdate {
  readonly phase?: GatewayP2pAttemptPhase;
  readonly iceState?: GatewayP2pIceState;
  readonly dataChannelState?: GatewayP2pDataChannelState;
  readonly authState?: GatewayP2pAuthState;
  readonly channelOpened?: boolean;
}

export interface GatewayP2pPeerLifecycleOptions {
  readonly p2pSessionId: string;
  readonly runtime: GatewayP2pRuntime;
  readonly timers: GatewayP2pTimers;
  readonly noiseEngine: GatewayP2pNoiseEngine;
  readonly gatewayX25519PrivateKey: () => Uint8Array;
  readonly authorizeFinal: () => Promise<GatewayP2pAuthoritySnapshot>;
  readonly getFinalMaterial: () => P2pBindingMaterial;
  readonly getNoiseBinding: () => GatewayP2pNoiseBinding;
  readonly onLocalCandidate: (candidate: string, mid: string) => void;
  readonly onLocalCandidateError: (error: GatewayP2pError) => void;
  readonly onGatheringState: (state: string) => void;
  readonly onAuthenticated: (
    auth: GatewayP2pAuthoritySnapshot,
    session: GatewayP2pNoiseSession,
  ) => Promise<void>;
  readonly onMessage: (message: ReassembledMessage) => Promise<void>;
  readonly onFailure: (error: GatewayP2pError) => void;
  readonly onStateChange: (update: GatewayP2pPeerStateUpdate) => void;
}

interface AnswerWaiter {
  readonly resolve: (sdp: string) => void;
  readonly reject: (error: GatewayP2pError) => void;
}

export class GatewayP2pPeerLifecycle {
  readonly #options: GatewayP2pPeerLifecycleOptions;
  #peerConnection: GatewayP2pPeerConnection | null = null;
  #dataChannel: GatewayP2pDataChannel | null = null;
  #noiseChannel: GatewayP2pNoiseChannel | null = null;
  #answerWaiter: AnswerWaiter | null = null;
  #offerMid = "0";
  #cancelIceTimer: (() => void) | null = null;
  #channelOpened = false;
  #closed = false;

  constructor(options: GatewayP2pPeerLifecycleOptions) {
    this.#options = options;
  }

  get channelOpened(): boolean {
    return this.#channelOpened;
  }

  get authenticated(): boolean {
    return this.#noiseChannel?.authenticated === true;
  }

  async acceptOffer(input: {
    readonly sdp: string;
    readonly mid: string;
    readonly config: GatewayP2pRtcConfig;
  }): Promise<string> {
    if (this.#closed || this.#peerConnection) {
      throw new GatewayP2pError("p2p_offer_invalid", "PeerConnection is not ready");
    }
    let peerConnection: GatewayP2pPeerConnection;
    try {
      peerConnection = this.#options.runtime.createPeerConnection(
        "sovrel-p2p-gateway",
        input.config,
      );
    } catch (error) {
      throw normalizeGatewayP2pError(error, "p2p_runtime_unavailable");
    }
    this.#peerConnection = peerConnection;
    this.#offerMid = input.mid;
    this.#attachPeerConnection(peerConnection);
    this.#scheduleIceTimeout();
    this.#options.onStateChange({
      phase: "offering",
      iceState: "checking",
    });
    try {
      peerConnection.setRemoteDescription(input.sdp, "offer");
    } catch (error) {
      throw new GatewayP2pError("p2p_offer_invalid", "WebRTC Offer was rejected", {
        cause: error,
      });
    }
    if (peerConnection.maxMessageSize() < PRIMARY_TRANSPORT_PROFILE.maxMessageSize) {
      throw new GatewayP2pError(
        "p2p_policy_disallowed",
        "DataChannel does not negotiate the primary transport profile",
      );
    }
    this.#options.onStateChange({ phase: "answering" });
    return this.#createAnswer(peerConnection);
  }

  addRemoteCandidate(candidateLine: string, mid: string): void {
    const peerConnection = this.#peerConnection;
    if (!peerConnection || this.#closed) {
      throw new GatewayP2pError("p2p_offer_invalid", "PeerConnection is not ready");
    }
    try {
      peerConnection.addRemoteCandidate(candidateLine, mid === "" ? this.#offerMid : mid);
    } catch (error) {
      throw new GatewayP2pError(
        "p2p_candidate_rejected",
        "Remote candidate was rejected",
        { cause: error },
      );
    }
  }

  async sendLogical(
    kind: import("@sovrel/p2p-transport").FragmentKind,
    payload: Uint8Array,
  ): Promise<void> {
    if (!this.#noiseChannel) {
      throw new GatewayP2pError("p2p_noise_protocol_error", "P2P Noise session is not ready");
    }
    await this.#noiseChannel.sendLogical(kind, payload);
  }

  async close(error = new GatewayP2pError("p2p_closed", "P2P peer closed")): Promise<unknown[]> {
    if (this.#closed) return [];
    this.#closed = true;
    this.#cancelIceTimer?.();
    this.#cancelIceTimer = null;
    const waiter = this.#answerWaiter;
    this.#answerWaiter = null;
    waiter?.reject(error);
    const errors: unknown[] = [];
    const noiseChannel = this.#noiseChannel;
    this.#noiseChannel = null;
    if (noiseChannel) {
      try {
        await noiseChannel.close();
      } catch (cause) {
        errors.push(cause);
      }
    }
    const channel = this.#dataChannel;
    this.#dataChannel = null;
    if (channel) {
      try {
        channel.close();
      } catch (cause) {
        errors.push(cause);
      }
    }
    this.#options.onStateChange({ dataChannelState: "closed" });
    const peerConnection = this.#peerConnection;
    this.#peerConnection = null;
    if (peerConnection) {
      try {
        peerConnection.close();
      } catch (cause) {
        errors.push(cause);
      }
    }
    return errors;
  }

  #attachPeerConnection(peerConnection: GatewayP2pPeerConnection): void {
    peerConnection.onLocalDescription((sdp, type) => {
      if (type !== "answer" || this.#closed) return;
      const waiter = this.#answerWaiter;
      this.#answerWaiter = null;
      waiter?.resolve(sdp);
    });
    peerConnection.onLocalCandidate((candidate, mid) => {
      if (this.#closed) return;
      try {
        this.#options.onLocalCandidate(candidate, mid);
      } catch (error) {
        this.#options.onLocalCandidateError(
          normalizeGatewayP2pError(error, "p2p_candidate_rejected"),
        );
      }
    });
    peerConnection.onGatheringStateChange((state) => {
      if (!this.#closed) this.#options.onGatheringState(state);
    });
    peerConnection.onIceStateChange((state) => {
      if (this.#closed) return;
      if (state === "failed") {
        this.#options.onStateChange({ iceState: "failed" });
        this.#options.onFailure(
          new GatewayP2pError("p2p_ice_failed", "WebRTC ICE failed"),
        );
      } else if (state === "closed") {
        this.#options.onFailure(
          new GatewayP2pError("p2p_closed", "WebRTC ICE closed"),
        );
      } else if (state === "disconnected" && this.authenticated) {
        this.#options.onFailure(
          new GatewayP2pError("p2p_webrtc_failed", "WebRTC ICE disconnected"),
        );
      } else if (state !== "new") {
        this.#options.onStateChange({ iceState: "checking" });
      }
    });
    peerConnection.onStateChange((state) => {
      if (this.#closed) return;
      if (state === "failed") {
        this.#options.onFailure(
          new GatewayP2pError("p2p_webrtc_failed", "WebRTC PeerConnection failed"),
        );
      } else if (state === "disconnected" && this.authenticated) {
        this.#options.onFailure(
          new GatewayP2pError("p2p_webrtc_failed", "WebRTC PeerConnection disconnected"),
        );
      } else if (state === "closed") {
        this.#options.onFailure(
          new GatewayP2pError("p2p_closed", "WebRTC PeerConnection closed"),
        );
      }
    });
    peerConnection.onDataChannel((channel) => this.#handleDataChannel(channel));
  }

  #createAnswer(peerConnection: GatewayP2pPeerConnection): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      this.#answerWaiter = { resolve, reject };
      try {
        peerConnection.setLocalDescription("answer");
      } catch (error) {
        this.#answerWaiter = null;
        reject(
          new GatewayP2pError("p2p_answer_invalid", "WebRTC Answer creation failed", {
            cause: error,
          }),
        );
      }
    });
  }

  #handleDataChannel(channel: GatewayP2pDataChannel): void {
    if (this.#closed || this.#dataChannel) {
      try {
        channel.close();
      } catch {
        /* reject duplicate or late channels */
      }
      if (!this.#closed) {
        this.#options.onFailure(
          new GatewayP2pError(
            "p2p_datachannel_rejected",
            "Only one P2P DataChannel is allowed",
          ),
        );
      }
      return;
    }
    let label = "";
    let protocol = "";
    try {
      label = channel.getLabel();
      protocol = channel.getProtocol();
    } catch {
      /* handled below */
    }
    if (label !== PRIMARY_TRANSPORT_PROFILE.dataChannelLabel || protocol !== "") {
      try {
        channel.close();
      } catch {
        /* reject invalid channel */
      }
      this.#options.onFailure(
        new GatewayP2pError(
          "p2p_datachannel_rejected",
          "P2P DataChannel label or protocol is invalid",
        ),
      );
      return;
    }
    let reliability;
    try {
      reliability = channel.getReliability?.() ?? null;
    } catch {
      reliability = null;
    }
    if (reliability?.ordered !== true || reliability.reliable !== true) {
      try {
        channel.close();
      } catch {
        /* reject unverifiable channel */
      }
      this.#options.onFailure(
        new GatewayP2pError(
          "p2p_datachannel_rejected",
          "DataChannel ordered/reliability could not be verified",
        ),
      );
      return;
    }
    this.#dataChannel = channel;
    this.#options.onStateChange({ dataChannelState: "connecting" });
    channel.onOpen(() => this.#handleDataChannelOpen());
    channel.onClosed(() => {
      if (!this.#noiseChannel) {
        this.#options.onFailure(
          new GatewayP2pError("p2p_closed", "P2P DataChannel closed"),
        );
      }
    });
    channel.onError(() => {
      if (!this.#noiseChannel) {
        this.#options.onFailure(
          new GatewayP2pError("p2p_webrtc_failed", "P2P DataChannel error"),
        );
      }
    });
    if (channel.isOpen()) this.#handleDataChannelOpen();
  }

  #handleDataChannelOpen(): void {
    if (this.#closed || this.#channelOpened || !this.#dataChannel) return;
    this.#channelOpened = true;
    this.#options.onStateChange({
      phase: "datachannel_open",
      iceState: "connected",
      dataChannelState: "open",
      authState: "handshaking",
      channelOpened: true,
    });
    this.#options.onStateChange({ phase: "noise_handshaking" });
    let noiseChannel: GatewayP2pNoiseChannel;
    try {
      noiseChannel = new GatewayP2pNoiseChannel({
        p2pSessionId: this.#options.p2pSessionId,
        channel: this.#dataChannel,
        profile: PRIMARY_TRANSPORT_PROFILE,
        noiseEngine: this.#options.noiseEngine,
        binding: this.#options.getNoiseBinding(),
        timers: this.#options.timers,
        authorize: this.#options.authorizeFinal,
        gatewayX25519PrivateKey: this.#options.gatewayX25519PrivateKey,
        onAuthenticated: async (input) => {
          await this.#options.onAuthenticated(input.auth, input.session);
          if (!this.#closed) {
            this.#options.onStateChange({
              phase: "authenticated",
              authState: "authenticated",
            });
          }
        },
        onMessage: this.#options.onMessage,
        onFailure: this.#options.onFailure,
      });
    } catch (error) {
      this.#options.onFailure(
        normalizeGatewayP2pError(error, "p2p_noise_protocol_error"),
      );
      return;
    }
    this.#noiseChannel = noiseChannel;
    noiseChannel.start();
  }

  #scheduleIceTimeout(): void {
    this.#cancelIceTimer?.();
    this.#cancelIceTimer = scheduleGatewayP2pTimeout(
      this.#options.timers,
      OFFER_ACCEPT_TIMEOUT_MS,
      () => {
        if (this.#closed || this.#channelOpened) return;
        this.#options.onStateChange({ iceState: "failed" });
        this.#options.onFailure(
          new GatewayP2pError("p2p_timeout", "P2P ICE/DTLS establishment timed out"),
        );
      },
    );
  }
}

