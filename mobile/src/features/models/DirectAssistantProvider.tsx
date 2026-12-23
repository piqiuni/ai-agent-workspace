import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import { useGatewaySource } from '../connect';
import { DirectAssistantSession } from './directAssistantSession';
import type { MobileModelController } from './modelController';
import {
  INITIAL_MOBILE_MODEL_STATE,
  type MobileModelState,
} from './types';
import { DirectAssistantContext } from './useDirectAssistant';

const UNAVAILABLE_DIRECT_ASSISTANT_STATE: MobileModelState = Object.freeze({
  ...INITIAL_MOBILE_MODEL_STATE,
  phase: 'offline',
  errorCode: 'gateway_not_ready',
});

export function DirectAssistantProvider({ children }: PropsWithChildren) {
  const source = useGatewaySource();
  const [state, setState] = useState(INITIAL_MOBILE_MODEL_STATE);
  const [controller, setController] = useState<MobileModelController | null>(null);
  const sessionRef = useRef<DirectAssistantSession | null>(null);
  const subscriptionRef = useRef<{
    readonly controller: MobileModelController;
    readonly unsubscribe: () => void;
  } | null>(null);

  useEffect(() => {
    sessionRef.current = new DirectAssistantSession();
    return () => {
      subscriptionRef.current?.unsubscribe();
      subscriptionRef.current = null;
      sessionRef.current?.dispose();
      sessionRef.current = null;
    };
  }, []);

  useEffect(() => {
    const session = sessionRef.current;
    if (!session) return;
    const next = session.sync(source);
    if (subscriptionRef.current?.controller === next && next !== null) {
      setState(next.getState());
      return;
    }
    subscriptionRef.current?.unsubscribe();
    subscriptionRef.current = null;
    if (!next) {
      setController(null);
      setState(UNAVAILABLE_DIRECT_ASSISTANT_STATE);
      return;
    }
    const unsubscribe = next.subscribe(setState);
    subscriptionRef.current = { controller: next, unsubscribe };
    setController(next);
    setState(next.getState());
  }, [source]);

  const value = useMemo(
    () => Object.freeze({ state, controller }),
    [controller, state],
  );
  return (
    <DirectAssistantContext.Provider value={value}>
      {children}
    </DirectAssistantContext.Provider>
  );
}
