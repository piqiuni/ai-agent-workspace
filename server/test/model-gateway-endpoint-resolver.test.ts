import assert from "node:assert/strict";
import test from "node:test";
import type { SqliteModelEndpointRepository } from "../src/db/modelGatewayRepository.js";
import { VaultEndpointResolver } from "../src/modelGateway/chat/endpointResolver.js";
import { ModelGatewayError } from "../src/modelGateway/errors.js";
import {
  DEFAULT_MODEL_ENDPOINT_TIMEOUTS,
  MODEL_ENDPOINT_SCHEMA_VERSION,
  type ModelEndpointRecord,
} from "../src/modelGateway/types.js";

const ENDPOINT: ModelEndpointRecord = {
  userId: "owner-a",
  id: "me:v1:11111111-1111-4111-8111-111111111111",
  schemaVersion: MODEL_ENDPOINT_SCHEMA_VERSION,
  displayName: "Public model",
  protocol: "openai-compatible-chat",
  baseUrl: "https://models.example.com/v1",
  networkClass: "public-https",
  authMode: "none",
  enabled: true,
  revision: 1,
  credentialRevision: null,
  credentialHint: null,
  models: [],
  timeouts: DEFAULT_MODEL_ENDPOINT_TIMEOUTS,
  createdAt: 1,
  updatedAt: 1,
};

function resolverWithLookup(lookup: () => Promise<readonly string[]>): VaultEndpointResolver {
  const repository = {
    getEndpoint: () => ENDPOINT,
    getCredential: () => null,
  } as unknown as SqliteModelEndpointRepository;
  return new VaultEndpointResolver({
    repository,
    lookup,
    getMasterSecret: () => {
      throw new Error("unused for authMode none");
    },
  });
}

test("pins the first validated DNS answer and never exposes a mutable answer to later resolution", async () => {
  let calls = 0;
  const resolver = resolverWithLookup(async () => {
    calls += 1;
    return calls === 1
      ? ["8.8.8.8", "2606:4700:4700::1111"]
      : ["127.0.0.1"];
  });

  const lease = await resolver.acquire({ userId: "owner-a", endpointId: ENDPOINT.id });
  assert.equal(calls, 1);
  assert.deepEqual(lease.verifiedAddresses, ["8.8.8.8", "2606:4700:4700::1111"]);
  assert.equal(Object.isFrozen(lease.verifiedAddresses), true);
  assert.throws(
    () => (lease.verifiedAddresses as string[]).push("127.0.0.1"),
    TypeError,
  );
  lease.release();
});

test("rejects a public hostname whose initial DNS answer rebinds to loopback, private, or metadata space", async () => {
  for (const answer of [
    ["127.0.0.1"],
    ["10.0.0.8"],
    ["169.254.169.254"],
    ["::ffff:169.254.169.254"],
  ]) {
    let calls = 0;
    const resolver = resolverWithLookup(async () => {
      calls += 1;
      return answer;
    });
    await assert.rejects(
      resolver.acquire({ userId: "owner-a", endpointId: ENDPOINT.id }),
      (error: unknown) =>
        error instanceof ModelGatewayError && error.code === "network_policy_mismatch",
    );
    assert.equal(calls, 1);
  }
});
