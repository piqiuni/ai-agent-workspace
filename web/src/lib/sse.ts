import { agyStreamPath, streamPath } from './api';

export type StreamPhase = 'connecting' | 'live' | 'retrying' | 'stopped';

export interface StreamCallbacks {
  onEvent(event: string, data: unknown, eventId: string | null): void;
  onPhase(phase: StreamPhase, attempt: number): void;
}

export interface StreamHandle {
  close(): void;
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

export function connectEventStream(path: string, callbacks: StreamCallbacks): StreamHandle {
  let closed = false;
  let attempt = 0;
  let lastEventId: string | null = null;
  let abortController: AbortController | null = null;
  let retryTimer: number | null = null;

  const cleanup = () => {
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    abortController?.abort();
    abortController = null;
  };

  const retry = (detail: string) => {
    if (closed) return;
    attempt += 1;
    callbacks.onPhase('retrying', attempt);
    const delay = Math.min(8_000, 800 + attempt * 700);
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      void run(detail);
    }, delay);
  };

  const run = async (detail: string): Promise<void> => {
    if (closed) return;
    callbacks.onPhase(attempt === 0 ? 'connecting' : 'retrying', attempt);
    abortController = new AbortController();

    try {
      const headers: Record<string, string> = { Accept: 'text/event-stream' };
      if (lastEventId) headers['Last-Event-ID'] = lastEventId;

      const response = await fetch(path, {
        headers,
        credentials: 'same-origin',
        signal: abortController.signal,
        cache: 'no-store',
      });

      if (!response.ok) {
        retry(`Stream HTTP ${response.status}`);
        return;
      }
      if (!response.body) {
        retry('Stream unavailable');
        return;
      }

      attempt = 0;
      callbacks.onPhase('live', 0);

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (!closed) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, '\n');

        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const raw = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf('\n\n');
          const frame = parseFrame(raw);
          if (!frame) continue;
          if (frame.id) lastEventId = frame.id;
          callbacks.onEvent(frame.event, readData(frame.data), frame.id);
        }
      }

      if (!closed) retry('Stream ended');
    } catch (error) {
      if (closed) return;
      const message = error instanceof Error ? error.message : 'Stream error';
      retry(message || detail);
    }
  };

  void run('connect');

  return {
    close() {
      closed = true;
      cleanup();
      callbacks.onPhase('stopped', attempt);
    },
  };
}

export function connectSessionStream(
  hostId: string,
  sessionId: string,
  callbacks: StreamCallbacks,
): StreamHandle {
  return connectEventStream(streamPath(hostId, sessionId), callbacks);
}

export function connectAgyStream(
  hostId: string,
  conversationId: string,
  callbacks: StreamCallbacks,
): StreamHandle {
  return connectEventStream(agyStreamPath(hostId, conversationId), callbacks);
}
