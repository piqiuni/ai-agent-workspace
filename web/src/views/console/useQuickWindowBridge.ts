import { useEffect, useRef } from 'react';
import { quickWindowDesktop } from '../../lib/quickWindowDesktop';

export function useQuickWindowBridge(
  onOpenSession: (hostId: string, sessionId: string) => void,
): void {
  const callbackRef = useRef(onOpenSession);
  callbackRef.current = onOpenSession;

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void quickWindowDesktop
      .listenOpenInMainWindow((payload) => {
        if (!disposed) {
          callbackRef.current(payload.hostId, payload.sessionId);
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
}
