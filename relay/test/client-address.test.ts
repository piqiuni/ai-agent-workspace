import assert from "node:assert/strict";
import test from "node:test";

import { createRelayClientAddressResolver } from "../src/clientAddress.js";

test("direct mode ignores forwarded headers", () => {
  const resolve = createRelayClientAddressResolver({ mode: "direct" });
  assert.equal(
    resolve("198.51.100.20", {
      "x-forwarded-for": "203.0.113.10",
      "cf-connecting-ip": "203.0.113.11",
    }),
    "198.51.100.20",
  );
});

test("trusted proxy mode accepts one strict IP only from loopback", () => {
  const xff = createRelayClientAddressResolver({
    mode: "trusted-loopback-proxy",
    header: "x-forwarded-for",
  });
  assert.equal(xff("127.0.0.1", { "x-forwarded-for": " 203.0.113.10 " }), "203.0.113.10");
  assert.equal(xff("::ffff:127.0.0.1", { "x-forwarded-for": "2001:db8::10" }), "2001:db8::10");
  assert.equal(xff("198.51.100.20", { "x-forwarded-for": "203.0.113.10" }), "198.51.100.20");
  assert.equal(
    xff("127.0.0.1", { "x-forwarded-for": "203.0.113.10, 127.0.0.1" }),
    "127.0.0.1",
  );
  assert.equal(xff("127.0.0.1", { "x-forwarded-for": ["203.0.113.10"] }), "127.0.0.1");
  assert.equal(xff("127.0.0.1", { "x-forwarded-for": "not-an-ip" }), "127.0.0.1");
  assert.equal(xff("127.0.0.1", {}), "127.0.0.1");

  const cloudflare = createRelayClientAddressResolver({
    mode: "trusted-loopback-proxy",
    header: "cf-connecting-ip",
  });
  assert.equal(
    cloudflare("::1", { "cf-connecting-ip": "203.0.113.12" }),
    "203.0.113.12",
  );
  assert.equal(
    cloudflare("::1", { "x-forwarded-for": "203.0.113.13" }),
    "::1",
  );
});
