import assert from "node:assert/strict";
import test from "node:test";
import {
  CSRF_COOKIE,
  csrfProtection,
  createCsrfToken,
  requestUsesHttps,
  setCsrfCookie,
} from "../src/csrf.ts";
import { env } from "../src/env.ts";

const LOOPBACK_HOST = "127.0.0.1";

function useEnv(host: string, mode: typeof env.remoteSecurityMode): () => void {
  const previousHost = env.host;
  const previousMode = env.remoteSecurityMode;
  env.host = host;
  env.remoteSecurityMode = mode;
  return () => {
    env.host = previousHost;
    env.remoteSecurityMode = previousMode;
  };
}

function request(
  overrides: {
    headers?: Record<string, string>;
    cookies?: Record<string, string>;
    protocol?: "http" | "https";
    session?: boolean;
  } = {},
) {
  const headers = overrides.headers ?? {};
  const cookies = overrides.cookies ?? {};
  return {
    method: "POST",
    protocol: overrides.protocol ?? "http",
    headers: { host: "127.0.0.1:8060", ...headers },
    cookies: overrides.session === false ? cookies : { ch_session: "signed-session", ...cookies },
  } as never;
}

function response() {
  return {
    statusCode: 200,
    body: null as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.body = body; return this; },
  } as never;
}

function cookieResponse() {
  const captured: {
    name?: string;
    value?: string;
    options?: Record<string, unknown>;
  } = {};
  const res = {
    cookie(name: string, value: string, options?: Record<string, unknown>) {
      captured.name = name;
      captured.value = value;
      captured.options = options;
    },
  } as never;
  return { captured, res };
}

test("loopback-dev leaves cookie writes compatible", () => {
  const restore = useEnv(LOOPBACK_HOST, "loopback-dev");
  try {
    const res = response();
    let called = 0;
    csrfProtection(request(), res, () => { called += 1; });
    assert.equal(called, 1);
    assert.equal(res.statusCode, 200);
  } finally {
    restore();
  }
});

test("remote-secure rejects missing and wrong CSRF tokens", () => {
  const restore = useEnv(LOOPBACK_HOST, "remote-secure");
  try {
    for (const cookies of [{}, { ch_csrf: "cookie-token" }]) {
      const res = response();
      let called = 0;
      csrfProtection(request({
        cookies,
        headers: cookies.ch_csrf ? { "x-csrf-token": "wrong" } : {},
      }), res, () => { called += 1; });
      assert.equal(called, 0);
      assert.equal(res.statusCode, 403);
      assert.equal((res.body as { code: string }).code, "csrf_token_invalid");
    }
  } finally {
    restore();
  }
});

test("remote-secure accepts matching token and rejects cross-origin requests", () => {
  const restore = useEnv(LOOPBACK_HOST, "remote-secure");
  try {
    const token = createCsrfToken();
    const accepted = response();
    let called = 0;
    csrfProtection(request({
      cookies: { ch_csrf: token },
      headers: { "x-csrf-token": token, origin: "http://127.0.0.1:8060" },
    }), accepted, () => { called += 1; });
    assert.equal(called, 1);
    assert.equal(accepted.statusCode, 200);

    const tunneled = response();
    csrfProtection(
      request({
        cookies: { ch_csrf: token },
        headers: {
          host: "gateway.example:8060",
          origin: "https://gateway.example:8060",
          "x-forwarded-proto": "https",
          "x-csrf-token": token,
        },
      }),
      tunneled,
      () => {
        called += 1;
      },
    );
    assert.equal(called, 2);
    assert.equal(tunneled.statusCode, 200);

    const rejected = response();
    csrfProtection(request({
      cookies: { ch_csrf: token },
      headers: { "x-csrf-token": token, origin: "https://evil.example" },
    }), rejected, () => { throw new Error("cross-origin request passed"); });
    assert.equal(rejected.statusCode, 403);
    assert.equal((rejected.body as { code: string }).code, "csrf_origin_rejected");
  } finally {
    restore();
  }
});

test("non-loopback bind enforces CSRF even when the environment asks for loopback-dev", () => {
  const restore = useEnv("192.0.2.10", "loopback-dev");
  try {
    const missing = response();
    let called = 0;
    csrfProtection(
      request({ headers: { host: "192.0.2.10:8060" } }),
      missing,
      () => {
        called += 1;
      },
    );
    assert.equal(called, 0);
    assert.equal(missing.statusCode, 403);
    assert.equal((missing.body as { code: string }).code, "csrf_token_invalid");

    const token = createCsrfToken();
    const accepted = response();
    csrfProtection(
      request({
        cookies: { ch_csrf: token },
        headers: {
          host: "192.0.2.10:8060",
          origin: "http://192.0.2.10:8060",
          "x-csrf-token": token,
        },
      }),
      accepted,
      () => {
        called += 1;
      },
    );
    assert.equal(called, 1);
    assert.equal(accepted.statusCode, 200);

    const rejected = response();
    csrfProtection(
      request({
        cookies: { ch_csrf: token },
        headers: {
          host: "192.0.2.10:8060",
          origin: "https://evil.example",
          "x-csrf-token": token,
        },
      }),
      rejected,
      () => {
        throw new Error("cross-origin request passed");
      },
    );
    assert.equal(rejected.statusCode, 403);
    assert.equal((rejected.body as { code: string }).code, "csrf_origin_rejected");
  } finally {
    restore();
  }
});

test("Bearer agents and requests without a session cookie stay exempt", () => {
  const restore = useEnv("192.0.2.10", "loopback-dev");
  try {
    const bearer = response();
    let called = 0;
    csrfProtection(
      request({
        headers: { host: "192.0.2.10:8060", authorization: "Bearer agent-token" },
      }),
      bearer,
      () => {
        called += 1;
      },
    );
    assert.equal(called, 1);

    const anonymous = response();
    csrfProtection(
      request({ session: false, headers: { host: "192.0.2.10:8060" } }),
      anonymous,
      () => {
        called += 1;
      },
    );
    assert.equal(called, 2);
  } finally {
    restore();
  }
});

test("CSRF cookie Secure follows the request scheme, not the exposure mode", () => {
  const restore = useEnv("192.0.2.10", "remote-secure");
  try {
    const token = createCsrfToken();
    const cases = [
      {
        label: "plain HTTP LAN",
        request: request({ protocol: "http", headers: { host: "192.0.2.10:8060" } }),
        secure: false,
      },
      {
        label: "direct HTTPS",
        request: request({ protocol: "https", headers: { host: "gateway.example:8060" } }),
        secure: true,
      },
      {
        label: "HTTPS tunnel",
        request: request({ headers: { host: "gateway.example:8060", "x-forwarded-proto": "https" } }),
        secure: true,
      },
      {
        label: "HTTP tunnel",
        request: request({
          headers: { host: "192.0.2.10:8060", "x-forwarded-proto": "http" },
        }),
        secure: false,
      },
    ];

    for (const scenario of cases) {
      assert.equal(requestUsesHttps(scenario.request), scenario.secure, scenario.label);
      const { captured, res } = cookieResponse();
      setCsrfCookie(res, token, requestUsesHttps(scenario.request));
      assert.equal(captured.name, CSRF_COOKIE, scenario.label);
      assert.equal(captured.value, token, scenario.label);
      assert.equal(captured.options?.secure, scenario.secure, scenario.label);
      assert.equal(captured.options?.httpOnly, false, scenario.label);
    }
  } finally {
    restore();
  }
});
