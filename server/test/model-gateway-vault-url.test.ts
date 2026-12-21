import assert from "node:assert/strict";
import test from "node:test";
import { ModelGatewayError } from "../src/modelGateway/errors.js";
import {
  assertProtocolAuthCompatibility,
  assertResolvedAddressesForNetworkClass,
  canonicalizeModelBaseUrl,
  classifyIpAddress,
} from "../src/modelGateway/urlPolicy.js";

function expectCode(operation: () => unknown, code: string): void {
  assert.throws(
    operation,
    (error: unknown) => error instanceof ModelGatewayError && error.code === code,
  );
}

test("canonicalizes public, loopback, and owner-private base URLs", () => {
  assert.deepEqual(
    canonicalizeModelBaseUrl("HTTPS://API.Example.COM:443/v1/", "public-https"),
    {
      baseUrl: "https://api.example.com/v1",
      origin: "https://api.example.com",
      hostname: "api.example.com",
      scheme: "https",
      networkClass: "public-https",
      requiresRuntimeDnsVerification: true,
    },
  );
  assert.equal(
    canonicalizeModelBaseUrl("http://LOCALHOST:11434/v1/", "loopback").baseUrl,
    "http://localhost:11434/v1",
  );
  assert.equal(
    canonicalizeModelBaseUrl("http://[::1]:8080/v1", "loopback").hostname,
    "::1",
  );
  assert.equal(
    canonicalizeModelBaseUrl("http://10.0.0.25:8000/v1/", "owner-private").baseUrl,
    "http://10.0.0.25:8000/v1",
  );
  assert.equal(
    canonicalizeModelBaseUrl("http://model.internal:8080/v1", "owner-private")
      .requiresRuntimeDnsVerification,
    true,
  );
});

test("enforces protocol, authentication, and transport combinations", () => {
  assertProtocolAuthCompatibility("openai-compatible-chat", "bearer", "public-https");
  assertProtocolAuthCompatibility("openai-responses", "bearer", "owner-private");
  assertProtocolAuthCompatibility("anthropic-messages", "anthropic-api-key", "public-https");
  assertProtocolAuthCompatibility("gemini-generate-content", "gemini-api-key", "public-https");
  assertProtocolAuthCompatibility("openai-compatible-chat", "none", "loopback");
  assertProtocolAuthCompatibility("anthropic-messages", "none", "owner-private");

  expectCode(
    () => assertProtocolAuthCompatibility("openai-compatible-chat", "none", "public-https"),
    "protocol_auth_mismatch",
  );
  expectCode(
    () => assertProtocolAuthCompatibility("anthropic-messages", "bearer", "public-https"),
    "protocol_auth_mismatch",
  );
  expectCode(
    () => assertProtocolAuthCompatibility("gemini-generate-content", "none", "public-https"),
    "protocol_auth_mismatch",
  );
});

test("blocks public endpoints that use HTTP, loopback, private, or special addresses", () => {
  expectCode(
    () => canonicalizeModelBaseUrl("http://api.example.com/v1", "public-https"),
    "network_policy_mismatch",
  );
  expectCode(
    () => canonicalizeModelBaseUrl("https://127.0.0.1/v1", "public-https"),
    "network_policy_mismatch",
  );
  expectCode(
    () => canonicalizeModelBaseUrl("https://10.0.0.1/v1", "public-https"),
    "network_policy_mismatch",
  );
  expectCode(
    () => canonicalizeModelBaseUrl("https://metadata.google.internal/v1", "public-https"),
    "unsafe_base_url",
  );
  expectCode(
    () => canonicalizeModelBaseUrl("https://224.0.0.1/v1", "public-https"),
    "unsafe_base_url",
  );
  expectCode(
    () => canonicalizeModelBaseUrl("https://[fe80::1]/v1", "public-https"),
    "unsafe_base_url",
  );
  expectCode(
    () => canonicalizeModelBaseUrl("https://[2001:db8::1]/v1", "public-https"),
    "unsafe_base_url",
  );
});

test("requires exact network classes and never maps loopback to owner-private", () => {
  expectCode(
    () => canonicalizeModelBaseUrl("http://10.0.0.1/v1", "loopback"),
    "network_policy_mismatch",
  );
  expectCode(
    () => canonicalizeModelBaseUrl("http://localhost:8000/v1", "owner-private"),
    "network_policy_mismatch",
  );
  expectCode(
    () => canonicalizeModelBaseUrl("https://8.8.8.8/v1", "owner-private"),
    "network_policy_mismatch",
  );
  expectCode(
    () => canonicalizeModelBaseUrl("http://169.254.169.254/latest", "owner-private"),
    "unsafe_base_url",
  );
  expectCode(
    () => canonicalizeModelBaseUrl("http://localhost.evil/v1", "loopback"),
    "network_policy_mismatch",
  );
});

test("rejects credentials, query/fragment, traversal, encoded separators, and unsupported ports", () => {
  for (const url of [
    "https://user:pass@api.example.com/v1",
    "https://api.example.com/v1?x=1",
    "https://api.example.com/v1#fragment",
    "https://api.example.com/v1/../admin",
    "https://api.example.com/v1/%2e%2e/admin",
    "https://api.example.com/v1%2fadmin",
    "https://api.example.com/v1%5cadmin",
    "https://api.example.com/a\\b",
  ]) {
    assert.throws(
      () => canonicalizeModelBaseUrl(url, "public-https"),
      (error: unknown) => error instanceof ModelGatewayError,
    );
  }
  expectCode(
    () => canonicalizeModelBaseUrl("https://api.example.com:0/v1", "public-https"),
    "invalid_base_url",
  );
  expectCode(
    () => canonicalizeModelBaseUrl("ftp://api.example.com/v1", "public-https"),
    "invalid_base_url",
  );
  expectCode(
    () => canonicalizeModelBaseUrl("https://api.example.com/V1/%ZZ", "public-https"),
    "unsafe_base_url",
  );
});

test("classifies literal addresses and validates every DNS answer at connect time", () => {
  assert.equal(classifyIpAddress("127.0.0.1"), "loopback");
  assert.equal(classifyIpAddress("::1"), "loopback");
  assert.equal(classifyIpAddress("::ffff:127.0.0.1"), "loopback");
  assert.equal(classifyIpAddress("10.0.2.3"), "private");
  assert.equal(classifyIpAddress("100.64.1.2"), "private");
  assert.equal(classifyIpAddress("172.31.0.1"), "private");
  assert.equal(classifyIpAddress("192.168.1.9"), "private");
  assert.equal(classifyIpAddress("fd00::1"), "private");
  assert.equal(classifyIpAddress("8.8.8.8"), "public");
  assert.equal(classifyIpAddress("2606:4700:4700::1111"), "public");
  assert.equal(classifyIpAddress("169.254.169.254"), "blocked");
  assert.equal(classifyIpAddress("0.0.0.0"), "blocked");
  assert.equal(classifyIpAddress("224.0.0.1"), "blocked");
  assert.equal(classifyIpAddress("2001:db8::1"), "blocked");

  assert.doesNotThrow(() =>
    assertResolvedAddressesForNetworkClass("public-https", [
      "8.8.8.8",
      "2606:4700:4700::1111",
    ]),
  );
  assert.doesNotThrow(() =>
    assertResolvedAddressesForNetworkClass("owner-private", ["10.0.0.2", "fd00::2"]),
  );
  assert.doesNotThrow(() =>
    assertResolvedAddressesForNetworkClass("loopback", ["127.0.0.1", "::1"]),
  );
  expectCode(
    () => assertResolvedAddressesForNetworkClass("public-https", ["8.8.8.8", "10.0.0.1"]),
    "unsafe_base_url",
  );
  expectCode(
    () => assertResolvedAddressesForNetworkClass("owner-private", ["8.8.8.8"]),
    "unsafe_base_url",
  );
  expectCode(
    () => assertResolvedAddressesForNetworkClass("public-https", []),
    "unsafe_base_url",
  );
});
