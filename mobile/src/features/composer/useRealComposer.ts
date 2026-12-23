import { useEffect, useMemo, useRef, useState } from 'react';

import { createMobileOperationId } from '../../shared/mobileOperationIds';
import type {
  GatewaySource,
  ReadyGatewayComposerTransport,
} from '../session/gatewaySource';
import { ComposerController } from './composerController';
import { createDeviceComposerPlatform } from './devicePlatform';
import {
  createRealComposerGatewayClient,
  type RealComposerTransport,
} from './realGatewayClient';
import {
  createPersistentUnknownWriteGuard,
  unavailableUnknownWriteGuard,
} from './unknownWriteGuard';
import {
  INITIAL_COMPOSER_STATE,
  type ComposerConnectionState,
  type ComposerPlatformAdapter,
  type ComposerState,
} from './types';

function connectionForSource(source: GatewaySource): ComposerConnectionState {
  if (source.state === 'ready') {
    return source.composerTransport ? 'ready' : 'error';
  }
  if (
    source.reason === 'initializing' ||
    source.reason === 'connecting' ||
    source.reason === 'authenticating' ||
    source.reason === 'reconnecting' ||
    source.reason === 'pairing-pending'
  ) {
    return 'loading';
  }
  if (source.reason === 'offline' || source.reason === 'no-gateway') {
    return 'offline';
  }
  return 'error';
}

export function useRealComposer(
  source: GatewaySource,
  sessionId: string | null,
  platformOverride?: ComposerPlatformAdapter,
): {
  readonly state: ComposerState;
  readonly controller: ComposerController | null;
} {
  const [state, setState] = useState<ComposerState>(INITIAL_COMPOSER_STATE);
  const controllerRef = useRef<ComposerController | null>(null);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const identityRef = useRef<string | null>(null);
  const sessionRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const localCounter = useRef(0);
  const transportRef = useRef<ReadyGatewayComposerTransport | null>(null);
  const platform = useMemo(
    () => platformOverride ?? createDeviceComposerPlatform(),
    [platformOverride],
  );
  transportRef.current =
    source.state === 'ready' && !source.fixtureControls
      ? source.composerTransport ?? null
      : null;
  const identity =
    source.state === 'ready'
      ? source.identity
      : source.state === 'not-ready'
        ? source.previousIdentity
        : null;
  const stableKey = identity
    ? `${identity.mode}:${identity.gatewayId}`
    : null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const current = controllerRef.current;
      unsubscribeRef.current?.();
      unsubscribeRef.current = null;
      controllerRef.current = null;
      identityRef.current = null;
      sessionRef.current = null;
      if (current) void current.dispose();
    };
  }, []);

  useEffect(() => {
    if (!sessionId) {
      const current = controllerRef.current;
      unsubscribeRef.current?.();
      unsubscribeRef.current = null;
      controllerRef.current = null;
      identityRef.current = null;
      sessionRef.current = null;
      if (current) void current.dispose();
      setState(INITIAL_COMPOSER_STATE);
      return;
    }
    const current = controllerRef.current;
    if (source.state === 'ready' && source.composerTransport && !source.fixtureControls) {
      if (
        current &&
        identityRef.current === stableKey &&
        sessionRef.current === sessionId
      ) {
        current.setConnectionState('ready');
        return;
      }
      if (current) {
        unsubscribeRef.current?.();
        unsubscribeRef.current = null;
        void current.dispose();
      }
      const transport: RealComposerTransport = {
        request: (method, params, options) => {
          const readyTransport = transportRef.current;
          if (!readyTransport) {
            return Promise.reject(new Error('composer_transport_unavailable'));
          }
          return readyTransport.request(method, params, options);
        },
        sendBinary: (payload) => {
          const readyTransport = transportRef.current;
          if (!readyTransport?.sendBinary) {
            return Promise.reject(new Error('composer_binary_transport_unavailable'));
          }
          return readyTransport.sendBinary(payload);
        },
      };
      const controller = new ComposerController(
        createRealComposerGatewayClient(transport, {
          sessionId,
          platform,
        }),
        platform,
        sessionId,
        {
          connection: 'ready',
          createOperationId: createMobileOperationId,
          createLocalId: () =>
            `local-${Date.now().toString(36)}-${++localCounter.current}`,
          unknownWriteGuard: (() => {
            try {
              return createPersistentUnknownWriteGuard({
                gatewayId: identity?.gatewayId ?? '',
                deviceId: identity?.deviceId ?? '',
                userScope: identity?.userScope ?? '',
                sessionId,
              });
            } catch {
              return unavailableUnknownWriteGuard;
            }
          })(),
        },
      );
      controllerRef.current = controller;
      identityRef.current = stableKey;
      sessionRef.current = sessionId;
      setState(controller.getState());
      unsubscribeRef.current = controller.subscribe((next) => {
        if (mountedRef.current) setState(next);
      });
      void controller.start();
      return;
    }
    if (
      current &&
      sessionRef.current === sessionId &&
      (stableKey === null || identityRef.current === stableKey)
    ) {
      current.setConnectionState(connectionForSource(source));
      return;
    }
    if (current) {
      unsubscribeRef.current?.();
      unsubscribeRef.current = null;
      controllerRef.current = null;
      identityRef.current = null;
      sessionRef.current = null;
      void current.dispose();
      setState(INITIAL_COMPOSER_STATE);
    }
  }, [
    platform,
    sessionId,
    source.state,
    source.state === 'not-ready' ? source.reason : null,
    source.state === 'not-ready' ? source.previousIdentity?.gatewayId : null,
    source.state === 'ready' ? source.identity.gatewayId : null,
    source.state === 'ready' ? source.composerTransport : null,
  ]);

  return {
    state,
    controller: controllerRef.current,
  };
}
