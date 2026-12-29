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
    request: { protocol: "http" },
  });

  assert.equal(descriptor.revision, "remote-entry-v2");
  assert.equal(descriptor.readOnly, true);
  assert.equal(descriptor.gateway.host, "127.0.0.1");
  assert.equal(descriptor.gateway.port, 8060);
  assert.equal(descriptor.gateway.exposure, "loopback");
  if (descriptor.gateway.suggestedLanOrigin !== null && descriptor.gateway.suggestedLanOrigin !== undefined) {
    assert.match(descriptor.gateway.suggestedLanOrigin, /^http:\/\/\d{1,3}(\.\d{1,3}){3}:8060$/);
  }
  assert.equal(descriptor.boundary.deploymentMode, "loopback");
  assert.equal(descriptor.boundary.bindMode, "loopback");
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

test("remote entry derives the deployment boundary from server-side request context", () => {
  const loopback = describeRemoteEntry({
    host: "127.0.0.1",
    port: 8060,
    sessionTtlMs: 90_000,
    configuredSecurityMode: "loopback-dev",
    request: { protocol: "http", trustedProxies: false },
  });
  assert.deepEqual(loopback.boundary, {
    deploymentMode: "loopback",
    bindMode: "loopback",
    scheme: "http",
    forwardedProto: null,
    trustedProxies: false,
    csrfEnforced: false,
    cspSet: false,
    secureCookie: false,
  });

  const lan = describeRemoteEntry({
    host: "0.0.0.0",
    port: 8060,
    sessionTtlMs: 90_000,
    configuredSecurityMode: "loopback-dev",
    request: { protocol: "http", trustedProxies: false },
  });
  assert.deepEqual(lan.boundary, {
    deploymentMode: "lan-http",
    bindMode: "non-loopback",
    scheme: "http",
    forwardedProto: null,
    trustedProxies: false,
    csrfEnforced: true,
    cspSet: true,
    secureCookie: false,
  });
  assert.ok(lan.warnings.some((warning) => warning.includes("plain HTTP LAN")));

  const proxied = describeRemoteEntry({
    host: "127.0.0.1",
    port: 8060,
    sessionTtlMs: 90_000,
    configuredSecurityMode: "remote-secure",
    request: { protocol: "http", forwardedProto: "https", trustedProxies: false },
  });
  assert.equal(proxied.boundary.deploymentMode, "https-proxy");
  assert.equal(proxied.boundary.scheme, "https");
  assert.equal(proxied.boundary.forwardedProto, "https");
  assert.equal(proxied.boundary.csrfEnforced, true);
  assert.ok(proxied.warnings.some((warning) => warning.includes("reverse proxy or tunnel")));

  const tunnel = describeRemoteEntry({
    host: "127.0.0.1",
    port: 8060,
    sessionTtlMs: 90_000,
    request: {
      protocol: "http",
      forwardedProto: "https, http",
      forwardedHost: "hub.example",
    },
  });
  assert.equal(tunnel.boundary.deploymentMode, "tunnel");
  assert.equal(tunnel.boundary.scheme, "https");
  assert.equal(tunnel.boundary.forwardedProto, "https");

  for (const request of [
    { protocol: "gopher" },
    { protocol: "http", forwardedProto: "ftp" },
    undefined,
  ]) {
    const unknown = describeRemoteEntry({
      host: "127.0.0.1",
      port: 8060,
      sessionTtlMs: 90_000,
      request,
    });
    if (request?.protocol === "http") {
      assert.equal(unknown.boundary.deploymentMode, "loopback");
      assert.equal(unknown.boundary.scheme, "http");
    } else {
      assert.equal(unknown.boundary.deploymentMode, "unknown");
      assert.equal(unknown.boundary.scheme, "unknown");
    }
    assert.equal(unknown.boundary.forwardedProto, null);
  }
});
