import type { ModelProtocol } from "../src/modelGateway/types.js";
import type {
  OpenAICompatibleEndpointLease,
  OpenAICompatibleEndpointResolver,
} from "../src/modelGateway/providers/openaiCompatibleTypes.js";

export function nativeLease(
  protocol: Exclude<ModelProtocol, "openai-compatible-chat">,
  baseUrl: string,
  credentialText: string | null,
): {
  readonly lease: OpenAICompatibleEndpointLease;
  readonly releases: () => number;
} {
  const credential = credentialText === null ? null : Buffer.from(credentialText, "utf8");
  let releases = 0;
  const authMode =
    protocol === "anthropic-messages"
      ? "anthropic-api-key"
      : protocol === "gemini-generate-content"
        ? "gemini-api-key"
        : "bearer";
  const lease: OpenAICompatibleEndpointLease = {
    endpointId: "me:v1:test-endpoint",
    displayName: "Test endpoint",
    protocol,
    baseUrl,
    networkClass: "public-https",
    authMode,
    credential,
    timeouts: {
      connectTimeoutMs: 1_000,
      firstEventTimeoutMs: 2_000,
      streamIdleTimeoutMs: 2_000,
      maxAttemptDurationMs: 10_000,
    },
    revision: 3,
    networkVerified: true,
    verifiedAddresses: ["8.8.8.8"],
    release() {
      releases += 1;
      credential?.fill(0);
    },
  };
  return { lease, releases: () => releases };
}

export function resolverFor(lease: OpenAICompatibleEndpointLease): OpenAICompatibleEndpointResolver {
  return {
    async acquire() {
      return lease;
    },
  };
}

export function sseResponse(blocks: readonly string[], status = 200): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const block of blocks) controller.enqueue(encoder.encode(block));
      controller.close();
    },
  });
  return new Response(body, {
    status,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

export function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export function sse(event: string | null, data: unknown): string {
  const encoded = typeof data === "string" ? data : JSON.stringify(data);
  return `${event ? `event: ${event}\n` : ""}data: ${encoded}\n\n`;
}
