import type {
  CanonicalChatRequest,
  CanonicalModelEvent,
  ModelDiscoveryRequest,
  ModelDiscoveryResult,
} from "../providers/openaiCompatibleTypes.js";

export interface DirectModelAdapter {
  streamChat(request: CanonicalChatRequest): AsyncIterable<CanonicalModelEvent>;
  listModels(request: ModelDiscoveryRequest): Promise<ModelDiscoveryResult>;
}
