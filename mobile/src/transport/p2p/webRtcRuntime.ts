import { P2pTransportError } from './errors';
import type {
  P2pRtcConfiguration,
  P2pRtcDataChannel,
  P2pRtcPeerConnection,
  P2pRtcSessionDescriptionInit,
  P2pWebRtcRuntime,
} from './types';

interface ReactNativeWebRtcModule {
  readonly RTCPeerConnection?: new (configuration: P2pRtcConfiguration) => P2pRtcPeerConnection;
  readonly version?: string;
  readonly default?: {
    readonly RTCPeerConnection?: new (
      configuration: P2pRtcConfiguration,
    ) => P2pRtcPeerConnection;
  };
}

/**
 * Loads react-native-webrtc only after the custom native module has confirmed
 * this is not Expo Go. The require stays behind this capability boundary so
 * Expo Go reports unavailable instead of crashing during module evaluation.
 */
export function loadReactNativeWebRtcRuntime(): P2pWebRtcRuntime | null {
  try {
    const loaded = require('react-native-webrtc') as ReactNativeWebRtcModule;
    const PeerConnection = loaded.RTCPeerConnection ?? loaded.default?.RTCPeerConnection;
    if (typeof PeerConnection !== 'function') return null;
    return Object.freeze({
      name: 'react-native-webrtc' as const,
      version: '155.0.2' as const,
      createPeerConnection(configuration: P2pRtcConfiguration): P2pRtcPeerConnection {
        return new PeerConnection(configuration);
      },
    });
  } catch {
    return null;
  }
}

export function assertReliableOrderedBinaryChannel(
  channel: P2pRtcDataChannel,
  expectedLabel: string,
): void {
  if (
    (channel.label !== undefined && channel.label !== expectedLabel) ||
    channel.ordered === false
  ) {
    throw new P2pTransportError('invalid_configuration');
  }
  try {
    channel.binaryType = 'arraybuffer';
  } catch {
    throw new P2pTransportError('datachannel_failed');
  }
}

export function asSessionDescription(
  init: P2pRtcSessionDescriptionInit,
): P2pRtcSessionDescriptionInit {
  return Object.freeze({ type: init.type, sdp: init.sdp });
}
