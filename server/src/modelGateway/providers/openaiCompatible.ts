import type { ModelCapabilities, ModelDescriptorInput } from "../types.js";
import { ModelGatewayError } from "../errors.js";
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
import {
  buildEndpointUrl,
  buildHeaders,
  buildOpenAIRequestBody,
  normalizeAdapterLimits,
  normalizeChatRequest,
  normalizeManualModels,
  validateEndpointLease,
} from "./openaiCompatibleValidation.js";
import { OpenAICompatibleSseParser } from "./openaiCompatibleSse.js";
import {
  OpenAICompatibleChunkDecoder,
  parseOpenAICompatibleJsonObject,
} from "./openaiCompatibleProtocol.js";
import { fetchPinnedEndpoint } from "./openaiCompatibleTransport.js";

type TimeoutHandle = ReturnType<typeof setTimeout>;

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
  const maybe = handle as TimeoutHandle & { unref?: () => void };
  maybe.unref?.();
  return handle;
}

function awaitAbortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  const reasonFor = (): StopRequested => {
    if (signal.reason instanceof StopRequested) return signal.reason;
    if (
      signal.reason instanceof DOMException &&
      signal.reason.name === "TimeoutError"
    ) {
      return new StopRequested("attempt_timeout", "connect");
    }
    return new StopRequested("canceled", "connect");
  };
  if (signal.aborted) return Promise.reject(reasonFor());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(reasonFor());
    };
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

function mapAcquisitionError(
  error: unknown,
  signal?: AbortSignal,
): OpenAICompatibleAdapterError {
  if (signal?.aborted) {
    return new OpenAICompatibleAdapterError("canceled", "connect");
  }
  if (
    error instanceof ModelGatewayError &&
    error.code === "network_verification_timeout"
  ) {
    return new OpenAICompatibleAdapterError("connect_timeout", "connect");
  }
  if (error instanceof OpenAICompatibleAdapterError) return error;
  return new OpenAICompatibleAdapterError("endpoint_unavailable", "resolve");
}

function releaseLease(lease: OpenAICompatibleEndpointLease | null): void {
  if (!lease) return;
  try {
    lease.release();
  } catch {
    // Releasing a failed lease must not expose its underlying error or secret.
  }
}

function explicitBoolean(value: unknown): "supported" | "unsupported" | null {
  if (value === true) return "supported";
  if (value === false) return "unsupported";
  return null;
}

function capabilityFromMetadata(item: Record<string, unknown>): Partial<ModelCapabilities> {
  const output: Partial<ModelCapabilities> = {};
  const capabilities =
    item.capabilities && typeof item.capabilities === "object" && !Array.isArray(item.capabilities)
      ? (item.capabilities as Record<string, unknown>)
      : null;
  const params = Array.isArray(item.supported_parameters)
    ? item.supported_parameters.filter((entry): entry is string => typeof entry === "string")
    : [];
  const architecture =
    item.architecture && typeof item.architecture === "object" && !Array.isArray(item.architecture)
      ? (item.architecture as Record<string, unknown>)
      : null;
  const modalities = Array.isArray(architecture?.input_modalities)
    ? architecture.input_modalities.filter((entry): entry is string => typeof entry === "string")
    : [];

  const streaming =
    explicitBoolean(capabilities?.streaming) ??
    (params.some((value) => value === "stream" || value === "streaming") ? "supported" : null);
  if (streaming) output.streaming = streaming;

  const tools =
    explicitBoolean(capabilities?.tools) ??
    explicitBoolean(capabilities?.tool_calling) ??
    (params.some((value) => value === "tools" || value === "tool_choice") ? "supported" : null);
  if (tools) output.toolCalling = tools;

  const vision =
    explicitBoolean(capabilities?.vision) ??
    explicitBoolean(capabilities?.image_input) ??
    (modalities.some((value) => value.toLowerCase() === "image") ? "supported" : null);
  if (vision) output.imageInput = vision;

  const structured =
    explicitBoolean(capabilities?.structured_output) ??
    (params.some((value) => value === "response_format" || value === "json_schema")
      ? "supported"
      : null);
  if (structured) output.structuredOutput = structured;

  const parallel =
    explicitBoolean(capabilities?.parallel_tool_calls) ??
    explicitBoolean(capabilities?.parallelToolCalls);
  if (parallel) output.parallelToolCalls = parallel;

  const usage = explicitBoolean(capabilities?.usage);
  if (usage) {
    output.usageInputTokens = usage;
    output.usageOutputTokens = usage;
  }

  const reasoning =
    explicitBoolean(capabilities?.reasoning_summary) ??
    (params.some((value) => value === "include_reasoning" || value === "reasoning")
      ? "supported"
      : null);
  if (reasoning) output.reasoningSummary = reasoning;

  return output;
}

function parseDiscoveredModels(
  payload: unknown,
  observedAt: number,
  endpointRevision: number,
  limits: OpenAICompatibleLimits,
): ModelDescriptorInput[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new OpenAICompatibleAdapterError("models_response_invalid", "parse");
  }
  const data = (payload as Record<string, unknown>).data;
  if (!Array.isArray(data)) {
    throw new OpenAICompatibleAdapterError("models_response_invalid", "parse");
  }
  if (data.length > limits.maxModels) {
    throw new OpenAICompatibleAdapterError("models_response_too_large", "parse");
  }
  const seen = new Set<string>();
  const models: ModelDescriptorInput[] = [];
  for (const entry of data) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new OpenAICompatibleAdapterError("models_response_invalid", "parse");
    }
    const item = entry as Record<string, unknown>;
    if (
      typeof item.id !== "string" ||
      !item.id.trim() ||
      item.id.length > 200 ||
      /[\u0000-\u001f\u007f]/.test(item.id)
    ) {
      throw new OpenAICompatibleAdapterError("models_response_invalid", "parse");
    }
    const modelId = item.id.trim();
    if (seen.has(modelId)) continue;
    seen.add(modelId);
    models.push({
      modelId,
      source: "discovered",
      capabilities: capabilityFromMetadata(item),
      observedAt,
      observedEndpointRevision: endpointRevision,
    });
  }
  return models;
}

async function readBoundedBody(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (!response.body) {
    throw new OpenAICompatibleAdapterError("models_response_invalid", "parse");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const result = await awaitAbortable(reader.read(), signal);
      if (result.done) break;
      if (!(result.value instanceof Uint8Array)) {
        throw new OpenAICompatibleAdapterError("models_response_invalid", "parse");
      }
      total += result.value.byteLength;
      if (total > maxBytes) {
        throw new OpenAICompatibleAdapterError("models_response_too_large", "parse");
      }
      chunks.push(result.value);
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Best-effort cancellation; no body content is logged.
    }
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export class OpenAICompatibleAdapter {
  private readonly resolver: OpenAICompatibleAdapterOptions["resolver"];
  private readonly transport: OpenAICompatibleTransport | null;
  private readonly now: () => number;
  private readonly limits: OpenAICompatibleLimits;

  constructor(options: OpenAICompatibleAdapterOptions) {
    if (!options?.resolver || typeof options.resolver.acquire !== "function") {
      throw new Error("OpenAI-compatible endpoint resolver is required");
    }
    this.resolver = options.resolver;
    this.transport = options.transport ?? null;
    this.now = options.now ?? (() => Date.now());
    this.limits = normalizeAdapterLimits(options.limits);
  }

  async listModels(request: ModelDiscoveryRequest): Promise<ModelDiscoveryResult> {
    if (
      !request ||
      typeof request !== "object" ||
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
    try {
      if (request.signal?.aborted) {
        throw new OpenAICompatibleAdapterError("canceled", "connect");
      }
      try {
        lease = await this.resolver.acquire({
          userId: request.userId,
          endpointId: request.endpointId,
          signal: request.signal,
        });
      } catch (error) {
        throw mapAcquisitionError(error, request.signal);
      }
      const canonical = validateLease(lease);
      const headers = buildHeaders(lease, "application/json", "application/json");
      const url = buildEndpointUrl(canonical, "/models");
      const response = await this.fetchWithTimeouts({
        url: url.toString(),
        init: {
          method: "GET",
          headers,
          redirect: "manual",
        },
        lease,
        externalSignal: request.signal,
      });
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
      const signal = this.activeSignalForModels(lease, request.signal);
      const bytes = await readBoundedBody(response, this.limits.maxDiscoveryBytes, signal);
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new OpenAICompatibleAdapterError("models_response_invalid", "parse");
      }
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        throw new OpenAICompatibleAdapterError("models_response_invalid", "parse");
      }
      const inputs = parseDiscoveredModels(payload, observedAt, lease.revision, this.limits);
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
      return {
        models,
        source: "discovered",
        warningCode: null,
        observedAt,
      };
    } catch (error) {
      if (error instanceof StopRequested) {
        throw new OpenAICompatibleAdapterError(error.code, error.phase);
      }
      throw error;
    } finally {
      releaseLease(lease);
    }
  }

  async *streamChat(
    input: CanonicalChatRequest,
  ): AsyncIterable<CanonicalModelEvent> {
    let request: CanonicalChatRequest;
    try {
      request = normalizeChatRequest(input, this.limits);
    } catch (error) {
      if (
        error instanceof OpenAICompatibleAdapterError ||
        error instanceof OpenAICompatibleStreamError
      ) {
        yield canonicalErrorEvent(error);
        return;
      }
      yield canonicalErrorEvent(
        new OpenAICompatibleAdapterError("invalid_request", "resolve"),
      );
      return;
    }
    if (request.signal?.aborted) {
      yield canonicalErrorEvent(new OpenAICompatibleAdapterError("canceled", "connect"));
      return;
    }

    let lease: OpenAICompatibleEndpointLease | null = null;
    try {
      try {
        lease = await this.resolver.acquire({
          userId: request.userId,
          endpointId: request.endpointId,
          signal: request.signal,
        });
      } catch (error) {
        yield canonicalErrorEvent(mapAcquisitionError(error, request.signal));
        return;
      }
      yield* this.streamWithLease(request, lease);
    } finally {
      releaseLease(lease);
    }
  }

  private async *streamWithLease(
    request: CanonicalChatRequest,
    lease: OpenAICompatibleEndpointLease,
  ): AsyncIterable<CanonicalModelEvent> {
    let canonical;
    let headers: Headers;
    let url: URL;
    let body: string;
    try {
      canonical = validateLease(lease);
      headers = buildHeaders(lease, "application/json", "text/event-stream");
      url = buildEndpointUrl(canonical, "/chat/completions");
      body = JSON.stringify(buildOpenAIRequestBody(request));
      if (Buffer.byteLength(body, "utf8") > this.limits.maxRequestChars) {
        throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
      }
    } catch (error) {
      yield canonicalErrorEvent(
        error instanceof OpenAICompatibleAdapterError
          ? error
          : new OpenAICompatibleAdapterError("endpoint_unavailable", "resolve"),
      );
      return;
    }

    const controller = new AbortController();
    let stopReason: StopRequested | null = null;
    let currentPhase: ErrorPhase = "connect";
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let response: Response | null = null;
    let connectTimer: TimeoutHandle | null = null;
    let firstEventTimer: TimeoutHandle | null = null;
    let idleTimer: TimeoutHandle | null = null;
    let totalTimer: TimeoutHandle | null = null;

    const clear = (handle: TimeoutHandle | null): null => {
      if (handle) clearTimeout(handle);
      return null;
    };
    const stop = (code: StopRequested["code"], phase: ErrorPhase): void => {
      if (stopReason) return;
      stopReason = new StopRequested(code, phase);
      controller.abort(stopReason);
    };
    const onExternalAbort = () => stop("canceled", currentPhase);
    if (request.signal) {
      if (request.signal.aborted) stop("canceled", currentPhase);
      else request.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    totalTimer = unrefTimeout(
      setTimeout(
        () => stop("attempt_timeout", currentPhase),
        lease.timeouts.maxAttemptDurationMs,
      ),
    );
    connectTimer = unrefTimeout(
      setTimeout(() => stop("connect_timeout", "connect"), lease.timeouts.connectTimeoutMs),
    );

    try {
      response = await awaitAbortable(
        this.fetchForLease(lease, url.toString(), {
          method: "POST",
          headers,
          body,
          redirect: "manual",
          signal: controller.signal,
        }),
        controller.signal,
      );
      connectTimer = clear(connectTimer);
      if (response.status >= 300 && response.status < 400) {
        await cancelResponse(response);
        throw statusError(response.status);
      }
      if (response.status !== 200) {
        await cancelResponse(response);
        throw statusError(response.status);
      }
      const contentType = (response.headers.get("content-type") ?? "")
        .split(";")[0]!
        .trim()
        .toLowerCase();
      if (contentType !== "text/event-stream" || !response.body) {
        await cancelResponse(response);
        throw new OpenAICompatibleAdapterError("upstream_protocol_error", "connect");
      }

      reader = response.body.getReader();
      currentPhase = "first_event";
      firstEventTimer = unrefTimeout(
        setTimeout(
          () => stop("first_event_timeout", "first_event"),
          lease.timeouts.firstEventTimeoutMs,
        ),
      );
      const parser = new OpenAICompatibleSseParser(this.limits);
      const decoder = new OpenAICompatibleChunkDecoder();
      let doneMarker = false;
      let failed = false;
      let sawAnyChunk = false;

      const processEvents = (
        sseEvents: ReturnType<OpenAICompatibleSseParser["feed"]>,
      ): CanonicalModelEvent[] => {
        const output: CanonicalModelEvent[] = [];
        for (const sse of sseEvents) {
          if (reader) {
            firstEventTimer = clear(firstEventTimer);
            currentPhase = "stream";
            idleTimer = clear(idleTimer);
            idleTimer = unrefTimeout(
              setTimeout(
                () => stop("stream_idle_timeout", "stream"),
                lease.timeouts.streamIdleTimeoutMs,
              ),
            );
          }
          if (sse.event === "error") {
            output.push({
              type: "error",
              code: "stream_unknown_error",
              phase: "stream",
              retryable: false,
            });
            failed = true;
            break;
          }
          if (sse.event !== null && sse.event !== "message") continue;
          const data = sse.data;
          if (!data) continue;
          if (data.trim() === "[DONE]") {
            doneMarker = true;
            break;
          }
          let payload: Record<string, unknown>;
          try {
            payload = parseOpenAICompatibleJsonObject(data, this.limits.maxJsonDepth);
          } catch (error) {
            if (error instanceof OpenAICompatibleStreamError) throw error;
            throw new OpenAICompatibleStreamError("json_invalid", "parse");
          }
          sawAnyChunk = true;
          const decoded = decoder.consume(payload);
          for (const event of decoded) {
            output.push(event);
            if (event.type === "error") failed = true;
          }
          if (failed) break;
        }
        return output;
      };

      while (!doneMarker && !failed) {
        const read = await awaitAbortable(reader.read(), controller.signal);
        if (read.done) break;
        if (!(read.value instanceof Uint8Array)) {
          throw new OpenAICompatibleStreamError("stream_chunk_invalid", "parse");
        }
        if (read.value.byteLength === 0) continue;
        for (const event of processEvents(parser.feed(read.value))) yield event;
      }

      if (!doneMarker && !failed) {
        for (const event of processEvents(parser.finish())) {
          yield event;
          if (event.type === "error") failed = true;
        }
      }
      try {
        await reader.cancel();
      } catch {
        // The provider may already have closed the stream.
      }
      if (!failed) {
        if (!sawAnyChunk && !doneMarker) {
          yield {
            type: "error",
            code: "upstream_protocol_error",
            phase: "stream",
            retryable: false,
          };
        } else {
          for (const event of decoder.finalize()) yield event;
        }
      }
    } catch (error) {
      if (error instanceof StopRequested || stopReason) {
        const reason =
          error instanceof StopRequested ? error : stopReason ?? new StopRequested("canceled", currentPhase);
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
        if (response?.status && response.status >= 400) {
          const classified = statusError(response.status);
          yield canonicalErrorEvent(classified);
        } else {
          yield canonicalErrorEvent(
            new OpenAICompatibleAdapterError("upstream_unreachable", "connect"),
          );
        }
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
        try {
          await reader.cancel();
        } catch {
          // Reader may already be closed or aborted.
        }
      } else if (response?.body) {
        await cancelResponse(response);
      }
    }
  }

  private async fetchWithTimeouts(args: {
    url: string;
    init: RequestInit;
    lease: OpenAICompatibleEndpointLease;
    externalSignal?: AbortSignal;
  }): Promise<Response> {
    const controller = new AbortController();
    let stopReason: StopRequested | null = null;
    const stop = (code: StopRequested["code"], phase: ErrorPhase): void => {
      if (stopReason) return;
      stopReason = new StopRequested(code, phase);
      controller.abort(stopReason);
    };
    const onExternalAbort = () => stop("canceled", "connect");
    if (args.externalSignal) {
      if (args.externalSignal.aborted) stop("canceled", "connect");
      else args.externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const connectTimer = unrefTimeout(
      setTimeout(() => stop("connect_timeout", "connect"), args.lease.timeouts.connectTimeoutMs),
    );
    const totalTimer = unrefTimeout(
      setTimeout(
        () => stop("attempt_timeout", "connect"),
        args.lease.timeouts.maxAttemptDurationMs,
      ),
    );
    try {
      return await awaitAbortable(
        this.fetchForLease(args.lease, args.url, {
          ...args.init,
          signal: controller.signal,
        }),
        controller.signal,
      );
    } catch (error) {
      if (error instanceof StopRequested || stopReason) {
        const reason = error instanceof StopRequested ? error : stopReason!;
        throw new OpenAICompatibleAdapterError(reason.code, reason.phase);
      }
      throw new OpenAICompatibleAdapterError("upstream_unreachable", "connect");
    } finally {
      clearTimeout(connectTimer);
      clearTimeout(totalTimer);
      args.externalSignal?.removeEventListener("abort", onExternalAbort);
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

  private activeSignalForModels(
    lease: OpenAICompatibleEndpointLease,
    externalSignal?: AbortSignal,
  ): AbortSignal {
    // Discovery bodies are read after the fetch timeout scope ends. A dedicated
    // signal with the endpoint's attempt limit bounds body consumption.
    const timeout = AbortSignal.timeout(lease.timeouts.maxAttemptDurationMs);
    return externalSignal ? AbortSignal.any([timeout, externalSignal]) : timeout;
  }
}

function validateLease(lease: OpenAICompatibleEndpointLease) {
  try {
    return validateEndpointLease(lease);
  } catch (error) {
    if (error instanceof OpenAICompatibleAdapterError) throw error;
    throw new OpenAICompatibleAdapterError("endpoint_policy_invalid", "resolve");
  }
}

async function cancelResponse(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Body cancellation is best-effort and never changes the classified error.
  }
}

export function createOpenAICompatibleAdapter(
  options: OpenAICompatibleAdapterOptions,
): OpenAICompatibleAdapter {
  return new OpenAICompatibleAdapter(options);
}
