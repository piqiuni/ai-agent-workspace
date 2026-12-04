import assert from "node:assert/strict";
import test from "node:test";

import {
  PROFILE_ID_PATTERN,
  PROFILE_SCHEMA_VERSION,
  canonicalProfileContentJson,
  classifyProfileField,
  computeProfileDigest,
  generateProfileId,
  isValidProfileId,
  parseProfileInput,
} from "../src/profileContract.js";

const ADR_0024_GOLDEN_CANONICAL_JSON =
  '{"displayName":"Codex Default","providerId":"codex","reference":{"cliExecutable":"codex","secretRefs":[{"kind":"env","name":"OPENAI_API_KEY"}],"workspacePaths":["/workspace/app"]},"schemaVersion":"profile-v1","syncable":{"defaultModel":"gpt-5.4","defaultPermission":"workspace","reasoningEffort":"medium"},"unknownFields":[{"classification":"unknown","field":"futureToggle","valueType":"boolean"}]}';

const ADR_0024_GOLDEN_DIGEST =
  "ddb231e06a9774c036f006619cefaa01f1ff966b40cc8cb8d0ef21f71c02e771";

test("ADR 0024 §4.1 ProfileV1 golden canonical JSON and digest vector", () => {
  const direct = computeProfileDigest({
    schemaVersion: PROFILE_SCHEMA_VERSION,
    providerId: "codex",
    displayName: "Codex Default",
    syncable: {
      defaultModel: "gpt-5.4",
      defaultPermission: "workspace",
      reasoningEffort: "medium",
    },
    reference: {
      cliExecutable: "codex",
      secretRefs: [{ kind: "env", name: "OPENAI_API_KEY" }],
      workspacePaths: ["/workspace/app"],
    },
    unknownFields: [
      { classification: "unknown", field: "futureToggle", valueType: "boolean" },
    ],
  });

  assert.equal(direct.canonicalJson, ADR_0024_GOLDEN_CANONICAL_JSON);
  assert.equal(direct.digest, ADR_0024_GOLDEN_DIGEST);

  // Key insertion order and duplicate set entries must normalize to the exact same digest.
  const parsed = parseProfileInput({
    reference: {
      workspacePaths: ["/workspace/app", "/workspace/app"],
      secretRefs: [
        { name: "OPENAI_API_KEY", kind: "env" },
        { kind: "env", name: "OPENAI_API_KEY" },
      ],
      cliExecutable: "codex",
    },
    displayName: "Codex Default",
    syncable: {
      reasoningEffort: "medium",
      defaultPermission: "workspace",
      defaultModel: "gpt-5.4",
    },
    providerId: "codex",
    futureToggle: true,
  });

  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.canonicalJson, ADR_0024_GOLDEN_CANONICAL_JSON);
  assert.equal(parsed.digest, ADR_0024_GOLDEN_DIGEST);
  assert.deepEqual(parsed.content.unknownFields, [
    { field: "futureToggle", valueType: "boolean", classification: "unknown" },
  ]);
});

test("profile ID generation uses independent opaque profile:v1:<uuid-v4>", () => {
  const first = generateProfileId();
  const second = generateProfileId();
  assert.match(first, PROFILE_ID_PATTERN);
  assert.match(second, PROFILE_ID_PATTERN);
  assert.notEqual(first, second);
  assert.equal(isValidProfileId(first), true);
  assert.equal(isValidProfileId("host-123"), false);
  assert.equal(isValidProfileId("profile:v1:NOT-A-UUID"), false);
  assert.equal(isValidProfileId("profile:v1:123E4567-E89B-42D3-A456-426614174000"), false);
});

test("canonical digest deduplicates and sorts collection arrays deterministically", () => {
  const a = parseProfileInput({
    providerId: "claude-code",
    displayName: "Claude Team",
    syncable: {
      defaultModel: "claude-sonnet-4-5",
      mcpServers: [
        { name: "zeta", transport: "https" as never, url: "https://z.example.com" },
      ],
    },
  });
  assert.equal(a.ok, false);

  const first = parseProfileInput({
    providerId: "claude-code",
    displayName: "Claude Team",
    syncable: {
      defaultModel: "claude-sonnet-4-5",
      codexSshTransport: "managed-websocket",
      mcpServers: [
        { name: "zeta", transport: "http", url: "https://z.example.com/mcp" },
        { name: "alpha", transport: "stdio", command: "npx -y mcp-alpha" },
      ],
    },
    reference: {
      hostAliases: ["prod-b", "prod-a", "prod-b"],
      workspacePaths: ["/srv/b", "/srv/a"],
      secretRefs: [
        { kind: "keychain", name: "CLAUDE_TOKEN" },
        { kind: "env", name: "ANTHROPIC_API_KEY" },
      ],
    },
  });
  const second = parseProfileInput({
    providerId: "claude-code",
    displayName: "Claude Team",
    syncable: {
      codexSshTransport: "managed-websocket",
      defaultModel: "claude-sonnet-4-5",
      mcpServers: [
        { name: "alpha", transport: "stdio", command: "npx -y mcp-alpha" },
        { name: "zeta", transport: "http", url: "https://z.example.com/mcp" },
      ],
    },
    reference: {
      workspacePaths: ["/srv/a", "/srv/b"],
      hostAliases: ["prod-a", "prod-b"],
      secretRefs: [
        { kind: "env", name: "ANTHROPIC_API_KEY" },
        { kind: "keychain", name: "CLAUDE_TOKEN" },
      ],
    },
  });

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (!first.ok || !second.ok) return;
  assert.equal(first.digest, second.digest);
  assert.equal(
    canonicalProfileContentJson(first.content),
    canonicalProfileContentJson(second.content),
  );
});

test("four-tier field classification rejects local-only and authorization keys at any depth", () => {
  assert.equal(classifyProfileField("defaultModel"), "syncable");
  assert.equal(classifyProfileField("secretRefs"), "reference");
  assert.equal(classifyProfileField("workspacePaths"), "reference");
  assert.equal(classifyProfileField("authJson"), "local-only");
  assert.equal(classifyProfileField("sshPrivateKey"), "local-only");
  assert.equal(classifyProfileField("apiKey"), "authorization");
  assert.equal(classifyProfileField("secretBundlePlaintext"), "authorization");
  assert.equal(classifyProfileField("custom_secret_header"), "authorization");
  assert.equal(classifyProfileField("futureToggle"), "unknown");

  const localOnlyPayloads = [
    { providerId: "codex", displayName: "A", authJson: "{}" },
    { providerId: "codex", displayName: "A", syncable: { codexHomeContents: "raw" } },
    { providerId: "codex", displayName: "A", reference: { homePath: "/home/user" } },
    { providerId: "codex", displayName: "A", extra: { sshPrivateKey: "nope" } },
    { providerId: "codex", displayName: "A", ptyState: { rows: 24 } },
    { providerId: "codex", displayName: "A", agentId: "agent-1" },
  ];

  for (const payload of localOnlyPayloads) {
    const res = parseProfileInput(payload);
    assert.equal(res.ok, false);
    if (res.ok) continue;
    assert.equal(res.code, "profile_forbidden_field");
    assert.equal(res.classification, "local-only");
  }

  const authPayloads = [
    { providerId: "codex", displayName: "A", apiKey: "123" },
    { providerId: "codex", displayName: "A", syncable: { accessToken: "abc" } },
    { providerId: "codex", displayName: "A", reference: { refresh_token: "abc" } },
    { providerId: "codex", displayName: "A", custom: { nestedSecretValue: "xyz" } },
    { providerId: "codex", displayName: "A", cek: "deadbeef" },
    { providerId: "codex", displayName: "A", deviceGrants: [] },
    { providerId: "codex", displayName: "A", my_api_key_v2: "val" },
    { providerId: "codex", displayName: "A", sessionCookie: "sid=1" },
    {
      providerId: "codex",
      displayName: "A",
      unknownFields: [{ field: "apiKey", valueType: "string", classification: "unknown" }],
    },
  ];

  for (const payload of authPayloads) {
    const res = parseProfileInput(payload);
    assert.equal(res.ok, false);
    if (res.ok) continue;
    assert.equal(res.code, "profile_forbidden_field");
    assert.equal(res.classification, "authorization");
  }
});

test("plaintext credential prefixes are rejected in syncable and reference values", () => {
  const credentialPayloads = [
    {
      providerId: "codex",
      displayName: "sk-live-secret-token-123456",
    },
    {
      providerId: "codex",
      displayName: "Valid Name",
      syncable: { defaultModel: "Bearer abcdef1234567890" },
    },
    {
      providerId: "codex",
      displayName: "Valid Name",
      reference: { cliExecutable: "-----BEGIN OPENSSH PRIVATE KEY-----" },
    },
    {
      providerId: "codex",
      displayName: "Valid Name",
      reference: { secretRefs: [{ kind: "env", name: "sk-proj-leaked-value-9999" }] },
    },
    {
      providerId: "codex",
      displayName: "Valid Name",
      syncable: {
        mcpServers: [{ name: "srv", transport: "stdio", command: "curl -H 'Bearer tok12345'" }],
      },
    },
  ];

  for (const payload of credentialPayloads) {
    const res = parseProfileInput(payload);
    assert.equal(res.ok, false);
    if (res.ok) continue;
    assert.equal(res.code, "profile_forbidden_field");
    assert.equal(res.classification, "authorization");
  }
});

test("endpointBaseUrl and mcpServers validate URL and non-secret boundaries", () => {
  const allowedUrls = [
    "https://api.openai.com/v1",
    "http://127.0.0.1:8080/v1",
    "http://localhost:11434",
  ];
  for (const endpointBaseUrl of allowedUrls) {
    const res = parseProfileInput({
      providerId: "codex",
      displayName: "Endpoint OK",
      syncable: { endpointBaseUrl },
    });
    assert.equal(res.ok, true, `expected ${endpointBaseUrl} to be accepted`);
  }

  const forbiddenUserinfo = parseProfileInput({
    providerId: "codex",
    displayName: "Bad URL",
    syncable: { endpointBaseUrl: "https://user:pass@api.openai.com/v1" },
  });
  assert.equal(forbiddenUserinfo.ok, false);
  if (!forbiddenUserinfo.ok) {
    assert.equal(forbiddenUserinfo.code, "profile_forbidden_field");
  }

  const invalidUrls = [
    "http://api.openai.com/v1",
    "https://api.openai.com/v1?key=123",
    "https://api.openai.com/v1#section",
    "file:///etc/passwd",
  ];
  for (const endpointBaseUrl of invalidUrls) {
    const res = parseProfileInput({
      providerId: "codex",
      displayName: "Invalid URL",
      syncable: { endpointBaseUrl },
    });
    assert.equal(res.ok, false, `expected ${endpointBaseUrl} to fail`);
  }

  const mcpWithHeaders = parseProfileInput({
    providerId: "codex",
    displayName: "MCP Bad",
    syncable: {
      mcpServers: [
        {
          name: "bad",
          transport: "http",
          url: "https://mcp.example.com",
          headers: { Authorization: "nope" },
        } as never,
      ],
    },
  });
  assert.equal(mcpWithHeaders.ok, false);
});

test("unknown fields are preserved as redacted metadata and never promoted to syncable", () => {
  const res = parseProfileInput({
    providerId: "agy",
    displayName: "AGY Profile",
    syncable: {
      defaultModel: "gemini-3-pro",
      unrecognizedSyncFlag: 42,
    },
    reference: {
      cliExecutable: "agy",
      unrecognizedRefObj: { nested: "non-secret-raw-value" },
    },
    experimentalList: ["a", "b"],
  });

  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.deepEqual(res.content.syncable, { defaultModel: "gemini-3-pro" });
  assert.deepEqual(res.content.reference, { cliExecutable: "agy" });
  assert.deepEqual(res.content.unknownFields, [
    { field: "experimentalList", valueType: "array", classification: "unknown" },
    { field: "unrecognizedRefObj", valueType: "object", classification: "unknown" },
    { field: "unrecognizedSyncFlag", valueType: "number", classification: "unknown" },
  ]);
  assert.equal(res.canonicalJson.includes("non-secret-raw-value"), false);
  assert.equal(res.canonicalJson.includes("42"), false);
});
