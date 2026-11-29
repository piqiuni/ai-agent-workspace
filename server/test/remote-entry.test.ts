import assert from "node:assert/strict";
import test from "node:test";

import { classifyBindExposure, describeRemoteEntry } from "../src/remoteEntry.js";

test("remote entry classifies loopback, all-interface, and specific binds", () => {
  assert.equal(classifyBindExposure("127.0.0.1"), "loopback");
  assert.equal(classifyBindExposure("::1"), "loopback");
  assert.equal(classifyBindExposure("[::1]"), "loopback");
  assert.equal(classifyBindExposure("localhost"), "loopback");
  assert.equal(classifyBindExposure("0.0.0.0"), "all_interfaces");
  assert.equal(classifyBindExposure("::"), "all_interfaces");
  assert.equal(classifyBindExposure(""), "all_interfaces");
  assert.equal(classifyBindExposure("192.0.2.10"), "specific_address");
});

test("remote entry reports the current boundary without granting authority", () => {
  const descriptor = describeRemoteEntry({
    host: "127.0.0.1",
    port: 8060,
    sessionTtlMs: 90_000,
  });

  assert.equal(descriptor.revision, "remote-entry-v1");
  assert.equal(descriptor.readOnly, true);
  assert.deepEqual(descriptor.gateway, {
    host: "127.0.0.1",
    port: 8060,
    exposure: "loopback",
  });
  assert.equal(descriptor.entrypoints.browser, "same_spa");
  assert.equal(descriptor.entrypoints.mobile, "responsive_same_spa");
  assert.equal(descriptor.session.cookieName, "ch_session");
  assert.equal(descriptor.session.httpOnly, true);
  assert.equal(descriptor.session.sameSite, "lax");
  assert.equal(descriptor.session.secure, false);
  assert.equal(descriptor.session.ttlSeconds, 90);
  assert.equal(descriptor.csrf.status, "not_enforced");
  assert.equal(descriptor.csp.status, "not_set");
  assert.equal(descriptor.relay.status, "not_configured");
  assert.ok(descriptor.warnings.some((warning) => warning.includes("not marked Secure")));
  assert.ok(descriptor.warnings.some((warning) => warning.includes("CSRF protection")));
  assert.ok(!descriptor.warnings.some((warning) => warning.includes("bind is not loopback")));
});

test("remote entry warns when the Gateway binds beyond loopback", () => {
  const descriptor = describeRemoteEntry({
    host: "0.0.0.0",
    port: 8060,
    sessionTtlMs: 1_000,
  });

  assert.equal(descriptor.gateway.exposure, "all_interfaces");
  assert.ok(descriptor.warnings.some((warning) => warning.includes("bind is not loopback")));
});
