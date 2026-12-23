import { useEffect, useRef, useState } from 'react';
import type { ScenarioId, SessionSummary } from '../../domain/types';
import { ComposerController } from './composerController';
import { createFixtureComposerGateway } from './fixtureGateway';
import { createFixtureComposerPlatform } from './fixturePlatform';
import { createMobileOperationId } from '../../shared/mobileOperationIds';
import {
  INITIAL_COMPOSER_STATE,
  type ComposerConnectionState,
  type ComposerState,
} from './types';

function connectionForScenario(scenarioId: ScenarioId): ComposerConnectionState {
  if (scenarioId === 'offline') return 'offline';
  if (scenarioId === 'loading') return 'loading';
  if (scenarioId === 'error') return 'error';
  return 'ready';
}

export function useFixtureComposer(
  session: SessionSummary | null,
  scenarioId: ScenarioId,
  enabled = true,
): {
  readonly state: ComposerState;
  readonly controller: ComposerController | null;
} {
  const [state, setState] = useState<ComposerState>(INITIAL_COMPOSER_STATE);
  const controllerRef = useRef<ComposerController | null>(null);
  const connectionRef = useRef<ComposerConnectionState>(connectionForScenario(scenarioId));
  connectionRef.current = connectionForScenario(scenarioId);
  const localCounter = useRef(0);

  const sessionId = session?.id ?? null;
  const sessionStatus = session?.status ?? null;
  const sessionProvider = session?.provider ?? null;
  const providerLabel = session?.providerLabel ?? null;
  const modelLabel = session?.modelLabel ?? null;

  useEffect(() => {
    if (!enabled || !session) {
      controllerRef.current = null;
      setState(INITIAL_COMPOSER_STATE);
      return undefined;
    }
    const controller = new ComposerController(
      createFixtureComposerGateway(session),
      createFixtureComposerPlatform(),
      session.id,
      {
        connection: connectionRef.current,
        createOperationId: createMobileOperationId,
        createLocalId: () =>
          `local-${Date.now().toString(36)}-${++localCounter.current}`,
      },
    );
    controllerRef.current = controller;
    setState(controller.getState());
    const unsubscribe = controller.subscribe(setState);
    void controller.start();
    return () => {
      unsubscribe();
      controllerRef.current = null;
      void controller.dispose();
    };
  }, [enabled, sessionId, sessionStatus, sessionProvider, providerLabel, modelLabel]);

  useEffect(() => {
    if (enabled) {
      controllerRef.current?.setConnectionState(connectionForScenario(scenarioId));
    }
  }, [enabled, scenarioId]);

  return {
    state,
    controller: controllerRef.current,
  };
}
