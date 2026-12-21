import {
  OpenAICompatibleStreamError,
  type OpenAICompatibleLimits,
} from "./openaiCompatibleTypes.js";

export interface OpenAICompatibleSseEvent {
  event: string | null;
  data: string;
}

/**
 * Incremental, bounded Server-Sent Events parser for an OpenAI-compatible
 * response body. It retains only the current line and event, never the whole
 * response, and reports content-free protocol errors.
 */
export class OpenAICompatibleSseParser {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private readonly dataLines: string[] = [];
  private eventName: string | null = null;
  private lineBuffer = "";
  private bytesSeen = 0;
  private eventsSeen = 0;
  private eventChars = 0;
  private ended = false;

  constructor(private readonly limits: OpenAICompatibleLimits) {}

  feed(chunk: Uint8Array): OpenAICompatibleSseEvent[] {
    if (this.ended) {
      throw new OpenAICompatibleStreamError("stream_chunk_invalid", "parse");
    }
    if (!(chunk instanceof Uint8Array) || chunk.byteLength === 0) {
      return [];
    }
    this.bytesSeen += chunk.byteLength;
    if (this.bytesSeen > this.limits.maxSseBytes) {
      throw new OpenAICompatibleStreamError("response_too_large", "stream");
    }

    let text: string;
    try {
      text = this.decoder.decode(chunk, { stream: true });
    } catch {
      throw new OpenAICompatibleStreamError("stream_utf8_invalid", "parse");
    }
    return this.consumeText(text);
  }

  finish(): OpenAICompatibleSseEvent[] {
    if (this.ended) return [];
    this.ended = true;
    let tail = "";
    try {
      tail = this.decoder.decode();
    } catch {
      throw new OpenAICompatibleStreamError("stream_utf8_invalid", "parse");
    }
    const events = this.consumeText(tail);
    if (this.lineBuffer) {
      const line = this.lineBuffer.endsWith("\r")
        ? this.lineBuffer.slice(0, -1)
        : this.lineBuffer;
      this.lineBuffer = "";
      const event = this.consumeLine(line);
      if (event) events.push(event);
    }
    const pending = this.dispatchEvent();
    if (pending) events.push(pending);
    return events;
  }

  private consumeText(text: string): OpenAICompatibleSseEvent[] {
    const events: OpenAICompatibleSseEvent[] = [];
    this.lineBuffer += text;
    let newline = this.lineBuffer.indexOf("\n");
    while (newline >= 0) {
      let line = this.lineBuffer.slice(0, newline);
      this.lineBuffer = this.lineBuffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.length > this.limits.maxSseLineChars) {
        throw new OpenAICompatibleStreamError("stream_line_too_long", "parse");
      }
      const event = this.consumeLine(line);
      if (event) events.push(event);
      if (this.lineBuffer.length > this.limits.maxSseLineChars) {
        throw new OpenAICompatibleStreamError("stream_line_too_long", "parse");
      }
      newline = this.lineBuffer.indexOf("\n");
    }
    return events;
  }

  private consumeLine(line: string): OpenAICompatibleSseEvent | null {
    if (line === "") return this.dispatchEvent();
    if (line.startsWith(":")) return null;

    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "data") {
      this.eventChars += value.length + (this.dataLines.length > 0 ? 1 : 0);
      if (this.eventChars > this.limits.maxSseEventChars) {
        throw new OpenAICompatibleStreamError("stream_event_too_large", "parse");
      }
      this.dataLines.push(value);
    } else if (field === "event") {
      this.eventName = value.slice(0, 256);
    }
    return null;
  }

  private dispatchEvent(): OpenAICompatibleSseEvent | null {
    if (this.dataLines.length === 0) {
      this.eventName = null;
      this.eventChars = 0;
      return null;
    }
    this.eventsSeen += 1;
    if (this.eventsSeen > this.limits.maxSseEvents) {
      throw new OpenAICompatibleStreamError("event_limit_exceeded", "stream");
    }
    const event: OpenAICompatibleSseEvent = {
      event: this.eventName,
      data: this.dataLines.join("\n"),
    };
    this.dataLines.length = 0;
    this.eventName = null;
    this.eventChars = 0;
    return event;
  }
}
