import { agyStreamPath, fetchHubStream, streamPath } from './api';

export type StreamPhase = 'connecting' | 'live' | 'retrying' | 'failed' | 'stopped';

export interface StreamCallbacks {
  onEvent(event: string, data: unknown, eventId: string | null): void;
  onPhase(phase: StreamPhase, attempt: number, detail?: string): void;
}

export interface StreamHandle {
  close(): void;
  retry(): void;
}

export interface StreamOptions {
  /**
   * Omit for the shared observer/speed streams, which intentionally reconnect
   * for the lifetime of the surface. Session streams pass a finite budget so a
   * dead SSH Host settles into a retryable error instead of spinning forever.
   */
  maxRetries?: number | null;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
}

interface ParsedFrame {
  event: string;
  id: string | null;
  data: string;
}

function parseFrame(raw: string): ParsedFrame | null {
  const lines = raw.split('\n');
  let event = 'message';
  let id: string | null = null;
  const data: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    const separator = line.indexOf(':');
    if (separator < 0) continue;
    const field = line.slice(0, separator);
    const value = line.slice(separator + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    else if (field === 'id') id = value;
    else if (field === 'data') data.push(value);
  }

  if (data.length === 0) return null;
  return { event, id, data: data.join('\n') };
}

function readData(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return data;
  }
}

export function connectEventStream(
  path: string,
  callbacks: StreamCallbacks,
  options: StreamOptions = {},
): StreamHandle {
  let closed = false;
  let attempt = 0;
  let lastEventId: string | null = null;
  let abortController: AbortController | null = null;
  let retryTimer: number | null = null;
  let terminal = false;
  const maxRetries =
    options.maxRetries === null || options.maxRetries === undefined
      ? null
      : Math.max(0, Math.trunc(options.maxRetries));
  const retryBaseDelayMs = Math.max(1, options.retryBaseDelayMs ?? 800);
  const retryMaxDelayMs = Math.max(
    retryBaseDelayMs,
    options.retryMaxDelayMs ?? 8_000,
  );

  const cleanup = () => {
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    abortController?.abort();
    abortController = null;
  };

  const retry = (detail: string) => {
    if (closed || terminal) return;
    if (maxRetries !== null && attempt >= maxRetries) {
      terminal = true;
      cleanup();
      callbacks.onPhase('failed', attempt, detail);
      return;
    }
    attempt += 1;
    callbacks.onPhase('retrying', attempt, detail);
    const delay = Math.min(
      retryMaxDelayMs,
      retryBaseDelayMs * 2 ** Math.max(0, attempt - 1),
    );
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      if (!closed && !terminal) void run(detail);
    }, delay);
  };

  const run = async (detail: string): Promise<void> => {
    if (closed || terminal) return;
    const controller = new AbortController();
    abortController = controller;
    const current = () => !closed && abortController === controller;

    try {
      const headers: Record<string, string> = { Accept: 'text/event-stream' };
      if (lastEventId) headers['Last-Event-ID'] = lastEventId;

      const response = await fetchHubStream(path, {
        headers,
        signal: controller.signal,
        cache: 'no-store',
      });

      if (!current()) return;
      if (!response.ok) {
        retry(`Stream HTTP ${response.status}`);
        return;
      }
      if (!response.body) {
        retry('Stream unavailable');
        return;
      }

      callbacks.onPhase('live', 0);
      if (!current()) return;

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (current()) {
        const chunk = await reader.read();
        if (!current()) return;
        if (chunk.done) break;
        buffer = (buffer + decoder.decode(chunk.value, { stream: true })).replace(/\r\n/g, '\n');

        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0 && current()) {
          const raw = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf('\n\n');
          const frame = parseFrame(raw);
          if (!frame) continue;
          // A 200 response followed by EOF is still a failed reconnect.
          attempt = 0;
          if (frame.id) lastEventId = frame.id;
          callbacks.onEvent(frame.event, readData(frame.data), frame.id);
        }
      }

      if (current()) retry('Stream ended');
    } catch (error) {
      if (!current()) return;
      const message = error instanceof Error ? error.message : 'Stream error';
      retry(message || detail);
    }
  };

  callbacks.onPhase('connecting', 0);
  void run('connect');

  return {
    close() {
      closed = true;
      cleanup();
      callbacks.onPhase('stopped', attempt);
    },
    retry() {
      if (closed) return;
      terminal = false;
      cleanup();
      attempt = 0;
      callbacks.onPhase('connecting', 0);
      void run('manual retry');
    },
  };
}

export function connectSessionStream(
  hostId: string,
  sessionId: string,
  callbacks: StreamCallbacks,
  options: StreamOptions = { maxRetries: 4 },
): StreamHandle {
  return connectEventStream(streamPath(hostId, sessionId), callbacks, options);
}

export function connectAgyStream(
  hostId: string,
  conversationId: string,
  callbacks: StreamCallbacks,
  options: StreamOptions = { maxRetries: 4 },
): StreamHandle {
  return connectEventStream(agyStreamPath(hostId, conversationId), callbacks, options);
}
