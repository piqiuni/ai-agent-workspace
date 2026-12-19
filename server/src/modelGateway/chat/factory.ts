import type { DatabaseSync } from "node:sqlite";
import { SqliteModelEndpointRepository } from "../../db/modelGatewayRepository.js";
import { ModelEndpointService } from "../service.js";
import { OpenAICompatibleAdapter } from "../providers/openaiCompatible.js";
import type { OpenAICompatibleFetch } from "../providers/openaiCompatibleTypes.js";
import { VaultEndpointResolver, type AddressLookup } from "./endpointResolver.js";
import { ModelChatService } from "./service.js";
import { SqliteModelChatStore } from "./sqliteStore.js";

export interface DirectModelChatFactoryOptions {
  database: DatabaseSync;
  fetch?: OpenAICompatibleFetch;
  lookup?: AddressLookup;
  getMasterSecret?: () => Buffer;
  now?: () => number;
}

export function createDirectModelChatService(
  options: DirectModelChatFactoryOptions,
): ModelChatService {
  const database = options.database;
  const endpointRepository = new SqliteModelEndpointRepository(database);
  const endpointService = new ModelEndpointService({
    repository: endpointRepository,
    getMasterSecret: options.getMasterSecret,
    now: options.now,
  });
  const resolver = new VaultEndpointResolver({
    repository: endpointRepository,
    getMasterSecret: options.getMasterSecret,
    lookup: options.lookup,
  });
  const adapter = new OpenAICompatibleAdapter({
    resolver,
    fetch: options.fetch,
    now: options.now,
  });
  return new ModelChatService({
    store: new SqliteModelChatStore(database),
    endpointRepository,
    endpointService,
    adapter,
    now: options.now,
  });
}
