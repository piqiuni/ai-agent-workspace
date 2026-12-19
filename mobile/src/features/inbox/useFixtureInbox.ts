import { useEffect, useRef, useState } from 'react';
import type { ScenarioId } from '../../domain/types';
import { createFixtureInboxGateway } from './fixtureGateway';
import { InboxController } from './inboxController';
import {
  EMPTY_INBOX_STATE,
  type InboxConfirmationProvider,
  type InboxState,
} from './types';

export function useFixtureInbox(
  scenarioId: ScenarioId,
  confirmation: InboxConfirmationProvider,
): {
  readonly state: InboxState;
  readonly controller: InboxController | null;
  refresh: () => Promise<void>;
} {
  const [state, setState] = useState<InboxState>(EMPTY_INBOX_STATE);
  const controllerRef = useRef<InboxController | null>(null);

  useEffect(() => {
    const controller = new InboxController({
      client: createFixtureInboxGateway(scenarioId),
      confirmation,
    });
    controllerRef.current = controller;
    setState(controller.getState());
    const unsubscribe = controller.subscribe(setState);
    void controller.load().then(() => {
      if (scenarioId === 'offline') controller.markOffline();
    });
    return () => {
      unsubscribe();
      controllerRef.current = null;
      void controller.dispose();
    };
  }, [confirmation, scenarioId]);

  return {
    state,
    controller: controllerRef.current,
    refresh: () => controllerRef.current?.refresh() ?? Promise.resolve(),
  };
}
