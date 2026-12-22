import { useEffect, useRef, useState } from 'react';
import type { ScenarioId } from '../../domain/types';
import { ArtifactController } from './artifactController';
import { createFixtureArtifactGateway } from './fixtureGateway';
import { EMPTY_ARTIFACT_STATE, type ArtifactState } from './types';

export function useFixtureArtifacts(
  scenarioId: ScenarioId,
  sessionId: string,
): {
  readonly state: ArtifactState;
  readonly controller: ArtifactController | null;
  refresh: () => Promise<void>;
} {
  const [state, setState] = useState<ArtifactState>(EMPTY_ARTIFACT_STATE);
  const controllerRef = useRef<ArtifactController | null>(null);

  useEffect(() => {
    const controller = new ArtifactController({
      client: createFixtureArtifactGateway(scenarioId),
    });
    controllerRef.current = controller;
    setState(controller.getState());
    const unsubscribe = controller.subscribe(setState);
    void controller.load(sessionId).then(() => {
      if (scenarioId === 'offline') controller.markOffline();
    });
    return () => {
      unsubscribe();
      controllerRef.current = null;
      void controller.dispose();
    };
  }, [scenarioId, sessionId]);

  return {
    state,
    controller: controllerRef.current,
    refresh: () => controllerRef.current?.refresh() ?? Promise.resolve(),
  };
}
