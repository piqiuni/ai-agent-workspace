import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, type Host } from '../../lib/api';

/**
 * Loads the Host list used by the console shell. A newer load supersedes an
 * older one, and unmounting makes any in-flight response inert.
 */
export function useHostsData() {
  const [hosts, setHosts] = useState<Host[]>([]);
  const [hostsLoading, setHostsLoading] = useState(true);
  const [hostsLoadError, setHostsLoadError] = useState('');
  const generation = useRef(0);
  const unknownPollAttempts = useRef(0);

  const loadHosts = useCallback(async (): Promise<void> => {
    const request = generation.current + 1;
    generation.current = request;
    setHostsLoading(true);
    setHostsLoadError('');
    try {
      const result = await api.hosts();
      if (generation.current !== request) return;
      unknownPollAttempts.current = 0;
      setHosts(result.hosts);
    } catch (cause) {
      if (generation.current !== request) return;
      setHostsLoadError(hostsLoadErrorMessage(cause, 'Could not load hosts'));
    } finally {
      if (generation.current === request) setHostsLoading(false);
    }
  }, []);

  const refreshHosts = useCallback(async (): Promise<void> => {
    const request = generation.current + 1;
    generation.current = request;
    try {
      const result = await api.hosts();
      if (generation.current !== request) return;
      setHosts(result.hosts);
    } catch {
      /* silent background refresh keeps last known host list intact */
    }
  }, []);

  useEffect(() => {
    void loadHosts();
    return () => {
      generation.current += 1;
    };
  }, [loadHosts]);

  const hasUnknownHost = hosts.some(
    (host) => host.enabled !== false && host.status === 'unknown',
  );
  useEffect(() => {
    if (!hasUnknownHost) {
      unknownPollAttempts.current = 0;
      return;
    }
    if (unknownPollAttempts.current >= 6) return;
    const delayMs = unknownPollAttempts.current === 0 ? 3_000 : 20_000;
    const timer = window.setTimeout(() => {
      unknownPollAttempts.current += 1;
      void refreshHosts();
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [hasUnknownHost, hosts, refreshHosts]);

  return {
    hosts,
    setHosts,
    hostsLoading,
    hostsLoadError,
    loadHosts,
    refreshHosts,
  };
}

/** Keeps Hub error messages intact while falling back for opaque failures. */
export function hostsLoadErrorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
