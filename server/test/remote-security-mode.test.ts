import assert from "node:assert/strict";
import test from "node:test";
import { env } from "../src/env.ts";
import { describeRemoteEntry } from "../src/remoteEntry.ts";
import {
  effectiveRemoteSecurityMode,
  REMOTE_CSP_POLICY,
} from "../src/remoteSecurity.ts";
import { securityHeaders } from "../src/securityHeaders.ts";

function withEnv(host: string, mode: typeof env.remoteSecurityMode): () => void {
  const previousHost = env.host;
  const previousMode = env.remoteSecurityMode;
  env.host = host;
  env.remoteSecurityMode = mode;
  return () => {
    env.host = previousHost;
    env.remoteSecurityMode = previousMode;
  };
}

function headerResponse() {
  const headers = new Map<string, string>();
  return {
    headers,
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
    },
  };
}

test("loopback keeps the configured mode and non-loopback always becomes secure", () => {
  assert.equal(effectiveRemoteSecurityMode("127.0.0.1", "loopback-dev"), "loopback-dev");
  assert.equal(effectiveRemoteSecurityMode("localhost", "loopback-dev"), "loopback-dev");
  assert.equal(effectiveRemoteSecurityMode("127.0.0.1", "remote-secure"), "remote-secure");

  for (const host of ["0.0.0.0", "::", "", "192.0.2.10", "gateway.example"]) {
    assert.equal(effectiveRemoteSecurityMode(host, "loopback-dev"), "remote-secure");
  }
});

test("security headers follow the effective mode", () => {
  {
    const restore = withEnv("127.0.0.1", "loopback-dev");
    try {
      const res = headerResponse();
      let nextCalls = 0;
      securityHeaders({} as never, res as never, () => {
        nextCalls += 1;
      });
      assert.equal(nextCalls, 1);
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("x-frame-options"), "SAMEORIGIN");
      assert.equal(res.headers.get("content-security-policy"), undefined);
    } finally {
      restore();
    }
  }

  {
    const restore = withEnv("127.0.0.1", "remote-secure");
    try {
      const res = headerResponse();
      securityHeaders({} as never, res as never, () => {});
      const csp = res.headers.get("content-security-policy");
      assert.equal(csp, REMOTE_CSP_POLICY);
      assert.ok(csp?.includes("script-src 'self'"));
      assert.ok(csp?.includes("connect-src 'self' ws: wss:"));
      assert.ok(csp?.includes("frame-ancestors 'self'"));
      assert.ok(!csp?.includes("unsafe-eval"));
    } finally {
      restore();
    }
  }

  {
    const restore = withEnv("0.0.0.0", "loopback-dev");
    try {
      const res = headerResponse();
      securityHeaders({} as never, res as never, () => {});
      assert.equal(res.headers.get("content-security-policy"), REMOTE_CSP_POLICY);
    } finally {
      restore();
    }
  }
});

test("remote entry descriptor reports enforced CSRF and CSP only when effective", () => {
  const loopback = describeRemoteEntry({
    host: "127.0.0.1",
    port: 8060,
    sessionTtlMs: 90_000,
    configuredSecurityMode: "loopback-dev",
  });
  assert.equal(loopback.csrf.status, "not_enforced");
  assert.equal(loopback.csp.status, "not_set");
  assert.equal(loopback.csp.policy, undefined);
  assert.ok(loopback.warnings.some((warning) => warning.includes("CSRF protection")));
  assert.ok(loopback.warnings.some((warning) => warning.includes("Content-Security-Policy")));

  const explicit = describeRemoteEntry({
    host: "127.0.0.1",
    port: 8060,
    sessionTtlMs: 90_000,
    configuredSecurityMode: "remote-secure",
  });
  assert.equal(explicit.csrf.status, "enforced");
  assert.equal(explicit.csp.status, "set");
  assert.equal(explicit.csp.policy, REMOTE_CSP_POLICY);
  assert.ok(!explicit.warnings.some((warning) => warning.includes("CSRF protection is not enforced")));
  assert.ok(!explicit.warnings.some((warning) => warning.includes("Policy is not set")));

  const nonLoopback = describeRemoteEntry({
    host: "0.0.0.0",
    port: 8060,
    sessionTtlMs: 90_000,
    configuredSecurityMode: "loopback-dev",
  });
  assert.equal(nonLoopback.csrf.status, "enforced");
  assert.equal(nonLoopback.csp.status, "set");
  assert.equal(nonLoopback.csp.policy, REMOTE_CSP_POLICY);
  assert.ok(nonLoopback.warnings.some((warning) => warning.includes("HTTPS or a trusted tunnel")));
});
