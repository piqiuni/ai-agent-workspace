import type { SqliteModelEndpointRepository } from "../../db/modelGatewayRepository.js";
import { OpenAICompatibleAdapterError } from "../providers/openaiCompatibleTypes.js";
import type {
  CanonicalChatRequest,
  CanonicalModelEvent,
  ModelDiscoveryRequest,
  ModelDiscoveryResult,
} from "../providers/openaiCompatibleTypes.js";
import type { DirectModelAdapter } from "./modelAdapter.js";

export class ModelProtocolAdapterRouter implements DirectModelAdapter {
  constructor(
    private readonly endpointRepository: SqliteModelEndpointRepository,
    private readonly openAICompatible: DirectModelAdapter,
    private readonly nativeProtocols: DirectModelAdapter,
  ) {}

  async *streamChat(request: CanonicalChatRequest): AsyncIterable<CanonicalModelEvent> {
    const endpoint = this.endpointRepository.getEndpoint(request.userId, request.endpointId);
    if (!endpoint || !endpoint.enabled) {
      throw new OpenAICompatibleAdapterError("endpoint_unavailable", "resolve");
    }
    const adapter =
      endpoint.protocol === "openai-compatible-chat"
        ? this.openAICompatible
        : this.nativeProtocols;
    yield* adapter.streamChat(request);
  }

  listModels(request: ModelDiscoveryRequest): Promise<ModelDiscoveryResult> {
    const endpoint = this.endpointRepository.getEndpoint(request.userId, request.endpointId);
    if (!endpoint || !endpoint.enabled) {
      return Promise.reject(new OpenAICompatibleAdapterError("endpoint_unavailable", "resolve"));
    }
    const adapter =
      endpoint.protocol === "openai-compatible-chat"
        ? this.openAICompatible
        : this.nativeProtocols;
    return adapter.listModels(request);
  }
}
