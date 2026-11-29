import assert from "node:assert/strict";
import test from "node:test";
import { csrfProtection, createCsrfToken } from "../src/csrf.ts";
import { env } from "../src/env.ts";

function request(overrides: Record<string, unknown> = {}) {
  const overrideHeaders = (overrides.headers as object | undefined) ?? {};
  const overrideCookies = (overrides.cookies as object | undefined) ?? {};
  return {
    method: "POST",
    protocol: "http",
    headers: { host: "127.0.0.1:8060", ...overrideHeaders },
    cookies: { ch_session: "signed-session", ...overrideCookies },
    ...overrides,
    headers: { host: "127.0.0.1:8060", ...overrideHeaders },
    cookies: { ch_session: "signed-session", ...overrideCookies },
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

test("loopback-dev leaves cookie writes compatible", () => {
  const previous = env.remoteSecurityMode;
  env.remoteSecurityMode = "loopback-dev";
  try {
    const res = response();
    let called = 0;
    csrfProtection(request(), res, () => { called += 1; });
    assert.equal(called, 1);
    assert.equal(res.statusCode, 200);
  } finally {
    env.remoteSecurityMode = previous;
  }
});

test("remote-secure rejects missing and wrong CSRF tokens", () => {
  const previous = env.remoteSecurityMode;
  env.remoteSecurityMode = "remote-secure";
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
    env.remoteSecurityMode = previous;
  }
});

test("remote-secure accepts matching token and rejects cross-origin requests", () => {
  const previous = env.remoteSecurityMode;
  env.remoteSecurityMode = "remote-secure";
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

    const rejected = response();
    csrfProtection(request({
      cookies: { ch_csrf: token },
      headers: { "x-csrf-token": token, origin: "https://evil.example" },
    }), rejected, () => { throw new Error("cross-origin request passed"); });
    assert.equal(rejected.statusCode, 403);
    assert.equal((rejected.body as { code: string }).code, "csrf_origin_rejected");
  } finally {
    env.remoteSecurityMode = previous;
  }
});
