import { api } from '../../lib/api';
import type { TranscriptStore } from '../../lib/transcriptStore';

/** Each stream opening owns its requests, including after A -> B -> A or manual retry. */
export function createSessionHistory(
  hostId: string,
  sessionId: string,
  store: TranscriptStore,
  setLoading: (loading: boolean) => void,
  setHasOlder: (hasOlder: boolean) => void,
  onError: (cause: unknown) => void,
) {
  let active = true;
  let loading = false;
  let loaded = false;
  return {
    get loaded() { return loaded; },
    close() { active = false; },
    async load() {
      if (!active || loading) return;
      loading = true;
      setLoading(true);
      try {
        const detail = await api.session(hostId, sessionId, {
          turns: 500, all: true, fresh: true, timeoutMs: 20_000,
        });
        if (!active) return;
        loaded = true;
        store.mergeTurns(detail.turns);
        setHasOlder(detail.hasOlder === true);
      } catch (cause) {
        if (active) onError(cause);
      } finally {
        loading = false;
        if (active) setLoading(false);
      }
    },
  };
}
