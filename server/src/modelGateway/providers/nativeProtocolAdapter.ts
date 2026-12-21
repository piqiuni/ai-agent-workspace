import {
  OpenAICompatibleAdapterError,
  OpenAICompatibleStreamError,
  canonicalErrorEvent,
  type CanonicalChatRequest,
  type CanonicalModelEvent,
  type ErrorPhase,
  type ModelDiscoveryRequest,
  type ModelDiscoveryResult,
  type OpenAICompatibleAdapterErrorCode,
  type OpenAICompatibleAdapterOptions,
  type OpenAICompatibleEndpointLease,
  type OpenAICompatibleLimits,
  type OpenAICompatibleTransport,
} from "./openaiCompatibleTypes.js";
import { fetchPinnedEndpoint } from "./openaiCompatibleTransport.js";
import {
  normalizeAdapterLimits,
  normalizeChatRequest,
  normalizeManualModels,
  validateEndpointLeaseForProtocols,
} from "./openaiCompatibleValidation.js";
import { OpenAICompatibleSseParser } from "./openaiCompatibleSse.js";
import {
  NATIVE_MODEL_PROTOCOLS,
  type NativeModelProtocol,
  type NativeProtocolCodec,
} from "./nativeProtocolCommon.js";
import { anthropicMessagesCodec } from "./anthropicMessages.js";
import { openAIResponsesCodec } from "./openaiResponses.js";
import { geminiGenerateContentCodec } from "./geminiGenerateContent.js";

type TimeoutHandle = ReturnType<typeof setTimeout>;

const CODECS: Readonly<Record<NativeModelProtocol, NativeProtocolCodec>> = Object.freeze({
  "openai-responses": openAIResponsesCodec,
  "anthropic-messages": anthropicMessagesCodec,
  "gemini-generate-content": geminiGenerateContentCodec,
});

class StopRequested extends Error {
  constructor(
    readonly code: Extract<
      OpenAICompatibleAdapterErrorCode,
      | "canceled"
      | "connect_timeout"
      | "first_event_timeout"
      | "stream_idle_timeout"
      | "attempt_timeout"
    >,
    readonly phase: ErrorPhase,
  ) {
    super(code);
    this.name = "StopRequested";
  }
}

function unrefTimeout(handle: TimeoutHandle): TimeoutHandle {
  (handle as TimeoutHandle & { unref?: () => void }).unref?.();
  return handle;
}

function clear(handle: TimeoutHandle | null): null {
  if (handle) clearTimeout(handle);
  return null;
}

function awaitAbortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  const reasonFor = (): StopRequested => {
    if (signal.reason instanceof StopRequested) return signal.reason;
    return new StopRequested("canceled", "connect");
  };
  if (signal.aborted) return Promise.reject(reasonFor());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(reasonFor());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function statusError(status: number): OpenAICompatibleAdapterError {
  if (status >= 300 && status < 400) {
    return new OpenAICompatibleAdapterError("upstream_redirect_blocked", "connect", status);
  }
  if (status === 401 || status === 403) {
    return new OpenAICompatibleAdapterError("upstream_auth_failed", "connect", status);
  }
  if (status === 429) {
    return new OpenAICompatibleAdapterError("upstream_rate_limited", "connect", status);
  }
  if (status === 400 || status === 404 || status === 405 || status === 409 || status === 422) {
    return new OpenAICompatibleAdapterError("upstream_invalid_request", "connect", status);
  }
  if (status === 408) {
    return new OpenAICompatibleAdapterError("upstream_request_timeout", "connect", status);
  }
  return new OpenAICompatibleAdapterError("upstream_failed", "connect", status);
}

function mapAcquisitionError(error: unknown): OpenAICompatibleAdapterError {
  return error instanceof OpenAICompatibleAdapterError
    ? error
    : new OpenAICompatibleAdapterError("endpoint_unavailable", "resolve");
}

async function cancelResponse(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Cancellation is best effort and never changes the classified error.
  }
}

export class NativeProtocolModelAdapter {
  private readonly resolver: OpenAICompatibleAdapterOptions["resolver"];
  private readonly transport: OpenAICompatibleTransport | null;
  private readonly now: () => number;
  private readonly limits: OpenAICompatibleLimits;

  constructor(options: OpenAICompatibleAdapterOptions) {
    if (!options?.resolver || typeof options.resolver.acquire !== "function") {
      throw new Error("Model endpoint resolver is required");
    }
    this.resolver = options.resolver;
    this.transport = options.transport ?? null;
    this.now = options.now ?? (() => Date.now());
    this.limits = normalizeAdapterLimits(options.limits);
  }

  async listModels(request: ModelDiscoveryRequest): Promise<ModelDiscoveryResult> {
    if (
      !request ||
      typeof request.userId !== "string" ||
      !request.userId ||
      typeof request.endpointId !== "string" ||
      !request.endpointId
    ) {
      throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
    }
    const observedAt = this.now();
    if (!Number.isSafeInteger(observedAt) || observedAt < 0) {
      throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
    }
    const manualModels = normalizeManualModels(request.manualModels);
    let lease: OpenAICompatibleEndpointLease | null = null;
    const controller = new AbortController();
    let stopReason: StopRequested | null = null;
    const onExternalAbort = () => {
      if (!stopReason) {
        stopReason = new StopRequested("canceled", "connect");
        controller.abort(stopReason);
      }
    };
    if (request.signal?.aborted) onExternalAbort();
    else request.signal?.addEventListener("abort", onExternalAbort, { once: true });
    let timer: TimeoutHandle | null = null;
    try {
      if (stopReason) throw stopReason;
      try {
        lease = await this.resolver.acquire({
          userId: request.userId,
          endpointId: request.endpointId,
        });
      } catch (error) {
        throw mapAcquisitionError(error);
      }
      const canonical = validateEndpointLeaseForProtocols(lease, NATIVE_MODEL_PROTOCOLS);
      const codec = CODECS[lease.protocol as NativeModelProtocol];
      timer = unrefTimeout(
        setTimeout(() => {
          stopReason = new StopRequested("attempt_timeout", "connect");
          controller.abort(stopReason);
        }, lease.timeouts.maxAttemptDurationMs),
      );
      let response: Response;
      try {
        response = await awaitAbortable(
          this.fetchForLease(
            lease,
            codec.modelsUrl(canonical).toString(),
            {
              method: "GET",
              headers: codec.buildHeaders(lease, "models"),
              redirect: "manual",
              signal: controller.signal,
            },
          ),
          controller.signal,
        );
      } catch (error) {
        if (error instanceof StopRequested || stopReason) throw error;
        throw new OpenAICompatibleAdapterError("upstream_unreachable", "connect");
      }
      if (response.status >= 300 && response.status < 400) {
        await cancelResponse(response);
        throw statusError(response.status);
      }
      if (response.status === 404 || response.status === 405 || response.status === 501) {
        await cancelResponse(response);
        if (manualModels.length > 0) {
          return {
            models: manualModels,
            source: "manual_fallback",
            warningCode: "models_endpoint_unavailable",
            observedAt,
          };
        }
        throw new OpenAICompatibleAdapterError(
          "models_endpoint_unavailable",
          "connect",
          response.status,
        );
      }
      if (response.status !== 200) {
        await cancelResponse(response);
        throw statusError(response.status);
      }
      const contentType = (response.headers.get("content-type") ?? "")
        .split(";")[0]!
        .trim()
        .toLowerCase();
      if (contentType !== "application/json" && !contentType.endsWith("+json")) {
        await cancelResponse(response);
        throw new OpenAICompatibleAdapterError("models_response_invalid", "parse");
      }
      if (!response.body) {
        throw new OpenAICompatibleAdapterError("models_response_invalid", "parse");
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      try {
        while (true) {
          const read = await awaitAbortable(reader.read(), controller.signal);
          if (read.done) break;
          if (!(read.value instanceof Uint8Array)) {
            throw new OpenAICompatibleAdapterError("models_response_invalid", "parse");
          }
          bytes += read.value.byteLength;
          if (bytes > this.limits.maxDiscoveryBytes) {
            throw new OpenAICompatibleAdapterError("models_response_too_large", "parse");
          }
          chunks.push(read.value);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      const combined = new Uint8Array(bytes);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(combined));
      } catch {
        throw new OpenAICompatibleAdapterError("models_response_invalid", "parse");
      }
      const inputs = codec.parseModels(payload, observedAt, lease.revision);
      let models;
      try {
        models = normalizeManualModels(inputs).map((model) => ({
          ...model,
          source: "discovered" as const,
          observedAt,
          observedEndpointRevision: lease!.revision,
        }));
      } catch {
        throw new OpenAICompatibleAdapterError("models_response_invalid", "parse");
      }
      return { models, source: "discovered", warningCode: null, observedAt };
    } catch (error) {
      if (error instanceof StopRequested || stopReason) {
        const reason = error instanceof StopRequested ? error : stopReason!;
        throw new OpenAICompatibleAdapterError(reason.code, reason.phase);
      }
      throw error;
    } finally {
      clear(timer);
      request.signal?.removeEventListener("abort", onExternalAbort);
      lease?.release();
    }
  }

  async *streamChat(request: CanonicalChatRequest): AsyncIterable<CanonicalModelEvent> {
    let lease: OpenAICompatibleEndpointLease | null = null;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let response: Response | null = null;
    const controller = new AbortController();
    let stopReason: StopRequested | null = null;
    let currentPhase: ErrorPhase = "connect";
    const stop = (code: StopRequested["code"], phase: ErrorPhase): void => {
      if (stopReason) return;
      stopReason = new StopRequested(code, phase);
      controller.abort(stopReason);
    };
    const onExternalAbort = () => stop("canceled", currentPhase);
    if (request.signal?.aborted) onExternalAbort();
    else request.signal?.addEventListener("abort", onExternalAbort, { once: true });
    let connectTimer: TimeoutHandle | null = null;
    let firstEventTimer: TimeoutHandle | null = null;
    let idleTimer: TimeoutHandle | null = null;
    let totalTimer: TimeoutHandle | null = null;
    try {
      if (stopReason) throw stopReason;
      const normalized = normalizeChatRequest(request, this.limits);
      try {
        lease = await this.resolver.acquire({
          userId: normalized.userId,
          endpointId: normalized.endpointId,
        });
      } catch (error) {
        throw mapAcquisitionError(error);
      }
      const canonical = validateEndpointLeaseForProtocols(lease, NATIVE_MODEL_PROTOCOLS);
      const codec = CODECS[lease.protocol as NativeModelProtocol];
      const url = codec.streamUrl(canonical, normalized.modelId);
      const headers = codec.buildHeaders(lease, "stream");
      const body = JSON.stringify(codec.buildRequestBody(normalized));
      if (body.length > this.limits.maxRequestChars) {
        throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
      }
      totalTimer = unrefTimeout(
        setTimeout(
          () => stop("attempt_timeout", currentPhase),
          lease.timeouts.maxAttemptDurationMs,
        ),
      );
      connectTimer = unrefTimeout(
        setTimeout(
          () => stop("connect_timeout", "connect"),
          lease.timeouts.connectTimeoutMs,
        ),
      );
      const fetchedResponse = await awaitAbortable(
        this.fetchForLease(lease, url.toString(), {
          method: "POST",
          headers,
          body,
          redirect: "manual",
          signal: controller.signal,
        }),
        controller.signal,
      );
      response = fetchedResponse;
      connectTimer = clear(connectTimer);
      if (fetchedResponse.status >= 300 && fetchedResponse.status < 400) {
        await cancelResponse(fetchedResponse);
        throw statusError(fetchedResponse.status);
      }
      if (fetchedResponse.status !== 200) {
        await cancelResponse(fetchedResponse);
        throw statusError(fetchedResponse.status);
      }
      const contentType = (fetchedResponse.headers.get("content-type") ?? "")
        .split(";")[0]!
        .trim()
        .toLowerCase();
      if (contentType !== "text/event-stream" || !fetchedResponse.body) {
        await cancelResponse(fetchedResponse);
        throw new OpenAICompatibleAdapterError("upstream_protocol_error", "connect");
      }
      reader = fetchedResponse.body.getReader();
      currentPhase = "first_event";
      firstEventTimer = unrefTimeout(
        setTimeout(
          () => stop("first_event_timeout", "first_event"),
          lease.timeouts.firstEventTimeoutMs,
        ),
      );
      const parser = new OpenAICompatibleSseParser(this.limits);
      const decoder = codec.createDecoder();
      let terminal = false;
      let sawEvent = false;
      const process = (
        events: ReturnType<OpenAICompatibleSseParser["feed"]>,
      ): CanonicalModelEvent[] => {
        const output: CanonicalModelEvent[] = [];
        for (const sse of events) {
          if (terminal) break;
          sawEvent = true;
          firstEventTimer = clear(firstEventTimer);
          currentPhase = "stream";
          idleTimer = clear(idleTimer);
          idleTimer = unrefTimeout(
            setTimeout(
              () => stop("stream_idle_timeout", "stream"),
              lease!.timeouts.streamIdleTimeoutMs,
            ),
          );
          if (sse.event === "error") {
            output.push({
              type: "error",
              code: "stream_unknown_error",
              phase: "stream",
              retryable: false,
            });
            terminal = true;
            break;
          }
          if (sse.data.trim() === "[DONE]") continue;
          const decoded = decoder.consume(sse.event, sse.data);
          for (const event of decoded) {
            output.push(event);
            if (event.type === "finish" || event.type === "error") terminal = true;
          }
        }
        return output;
      };
      while (!terminal) {
        const read = await awaitAbortable(reader.read(), controller.signal);
        if (read.done) break;
        if (!(read.value instanceof Uint8Array)) {
          throw new OpenAICompatibleStreamError("stream_chunk_invalid", "parse");
        }
        if (!read.value.byteLength) continue;
        for (const event of process(parser.feed(read.value))) yield event;
      }
      if (!terminal) {
        for (const event of process(parser.finish())) yield event;
      }
      if (!terminal) {
        const finalEvents = sawEvent ? decoder.finish() : [{
          type: "error" as const,
          code: "upstream_protocol_error",
          phase: "stream" as const,
          retryable: false as const,
        }];
        for (const event of finalEvents) yield event;
      }
    } catch (error) {
      if (error instanceof StopRequested || stopReason) {
        const reason = error instanceof StopRequested ? error : stopReason!;
        yield {
          type: "error",
          code: reason.code,
          phase: reason.phase,
          retryable: false,
        };
      } else if (
        error instanceof OpenAICompatibleAdapterError ||
        error instanceof OpenAICompatibleStreamError
      ) {
        yield canonicalErrorEvent(error);
      } else if (currentPhase === "connect") {
        yield canonicalErrorEvent(
          new OpenAICompatibleAdapterError("upstream_unreachable", "connect"),
        );
      } else {
        yield {
          type: "error",
          code: "upstream_protocol_error",
          phase: currentPhase,
          retryable: false,
        };
      }
    } finally {
      clear(connectTimer);
      clear(firstEventTimer);
      clear(idleTimer);
      clear(totalTimer);
      request.signal?.removeEventListener("abort", onExternalAbort);
      if (reader) {
        await reader.cancel().catch(() => undefined);
      } else if (response?.body) {
        await cancelResponse(response);
      }
      lease?.release();
    }
  }

  private fetchForLease(
    lease: OpenAICompatibleEndpointLease,
    url: string,
    init: RequestInit,
  ): Promise<Response> {
    const request = { url, init, lease };
    return this.transport
      ? this.transport(request)
      : fetchPinnedEndpoint(request);
  }
}
