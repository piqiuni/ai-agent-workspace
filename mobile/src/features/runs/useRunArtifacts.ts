import { useEffect, useRef, useState } from 'react';
import { ArtifactController } from '../artifacts/artifactController';
import {
  EMPTY_ARTIFACT_STATE,
  type ArtifactGatewayClient,
  type ArtifactState,
} from '../artifacts/types';
import type { RunsTaskItem } from './types';

export function runArtifactScopeId(task: RunsTaskItem): string {
  return task.conversationId ?? task.id;
}

function unavailableState(revision: number): ArtifactState {
  return Object.freeze({
    ...EMPTY_ARTIFACT_STATE,
    phase: 'error',
    errorCode: 'artifacts_unavailable',
    revision,
  });
}

export function useRunArtifacts(
  task: RunsTaskItem | null,
  createClient: ((task: RunsTaskItem) => ArtifactGatewayClient) | null,
): {
  readonly state: ArtifactState;
  readonly controller: ArtifactController | null;
  refresh: () => Promise<void>;
} {
  const taskId = task?.id ?? null;
  const scopeId = task ? runArtifactScopeId(task) : null;
  const taskRevision = task?.updatedAt ?? 0;
  const [state, setState] = useState<ArtifactState>(() =>
    task && scopeId && createClient
      ? EMPTY_ARTIFACT_STATE
      : unavailableState(0),
  );
  const controllerRef = useRef<ArtifactController | null>(null);

  useEffect(() => {
    const current = controllerRef.current;
    if (current) {
      controllerRef.current = null;
      void current.dispose();
    }
    if (!task || !scopeId || !createClient) {
      setState((previous) => unavailableState(previous.revision + 1));
      return undefined;
    }
    const controller = new ArtifactController({
      client: createClient(task),
    });
    controllerRef.current = controller;
    setState(controller.getState());
    const unsubscribe = controller.subscribe(setState);
    void controller.load(scopeId);
    return () => {
      unsubscribe();
      if (controllerRef.current === controller) controllerRef.current = null;
      void controller.dispose();
    };
  }, [createClient, scopeId, taskId, taskRevision]);

  return {
    state,
    controller: controllerRef.current,
    refresh: () => controllerRef.current?.refresh() ?? Promise.resolve(),
  };
}
