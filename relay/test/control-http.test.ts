import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import test, { type TestContext } from "node:test";
import {
  ControlHttpServer,
  PublicRelayControlPlane,
  hashOpsAdminToken,
  type ControlHttpServerOptions,
  type PublicAccountView,
  type PublicDeviceView,
  type PublicPushCredentialView,
  type PublicRouteView,
} from "../src/control/index.js";

const METADATA_KEY = Buffer.alloc(32, 0x81);
const PUSH_KEY = Buffer.alloc(32, 0x82);
const OPS_TOKEN = "ops-admin-token-0123456789abcdef";
const OPS_HASH = hashOpsAdminToken(OPS_TOKEN);
const NOW = 200_000;

interface TenantFixture {
  readonly account: PublicAccountView;
  readonly adminToken: string;
  readonly gateway: PublicDeviceView;
  readonly mobile: PublicDeviceView;
  readonly route: PublicRouteView;
  readonly credentialId: string;
  readonly push: PublicPushCredentialView;
  readonly pushToken: string;
}

interface JsonResponse {
  readonly response: {
    readonly status: number;
    readonly headers: Headers;
  };
  readonly text: string;
  readonly body: any;
}

function createPlane(
  onPersist?: () => void,
): PublicRelayControlPlane {
  return new PublicRelayControlPlane({
    now: () => NOW,
    metadataHmacKey: METADATA_KEY,
    pushEncryptionKey: PUSH_KEY,
    ...(onPersist === undefined ? {} : { onPersist }),
  });
}

function createAccount(
  plane: PublicRelayControlPlane,
  label: string,
  maxControlRequestsPerWindow = 300,
) {
  return plane.createAccount({
    displayName: `${label}-account`,
    quotas: { maxControlRequestsPerWindow },
  });
}

function seedTenant(
  plane: PublicRelayControlPlane,
  label: string,
): TenantFixture {
  const created = createAccount(plane, label);
  const accountId = created.account.accountId;
  const gateway = plane.registerDevice(accountId, {
    kind: "gateway",
    displayName: `${label}-gateway`,
  });
  const mobile = plane.registerDevice(accountId, {
    kind: "mobile",
    displayName: `${label}-mobile`,
  });
  const route = plane.registerRoute(accountId, {
    gatewayDeviceId: gateway.deviceId,
    mobileDeviceId: mobile.deviceId,
    label: `${label}-route`,
  });
  const credential = plane.issueJoinCredential(accountId, route.routeId, "mobile");
  const pushToken = `push-token-${label}-0123456789abcdef`;
  const push = plane.registerPushCredential(accountId, {
    deviceId: mobile.deviceId,
    routeId: route.routeId,
    platform: "ios",
    token: pushToken,
  });
  return {
    account: created.account,
    adminToken: created.adminToken,
    gateway,
    mobile,
    route,
    credentialId: credential.credentialId,
    push,
    pushToken,
  };
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function jsonHeaders(token: string): Record<string, string> {
  return { ...bearer(token), "content-type": "application/json" };
}

async function requestJson(url: string, init: RequestInit = {}): Promise<JsonResponse> {
  const headers = new Headers(init.headers);
  const outgoingHeaders: Record<string, string> = {};
  headers.forEach((value, key) => {
    outgoingHeaders[key] = value;
  });
  return new Promise<JsonResponse>((resolve, reject) => {
    const request = httpRequest(
      url,
      { method: init.method ?? "GET", headers: outgoingHeaders },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let body: unknown = null;
          try {
            body = JSON.parse(text);
          } catch {
            body = text;
          }
          const headerEntries: Array<[string, string]> = [];
          for (const [key, value] of Object.entries(response.headers)) {
            if (value === undefined) continue;
            headerEntries.push([key, Array.isArray(value) ? value.join(", ") : value]);
          }
          resolve({
            response: {
              status: response.statusCode ?? 0,
              headers: new Headers(headerEntries),
            },
            text,
            body,
          });
        });
      },
    );
    request.on("error", reject);
    if (typeof init.body === "string") request.write(init.body);
    request.end();
  });
}

function assertSafeHeaders(response: { readonly headers: Headers }): void {
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
}

function assertError(response: JsonResponse, status: number, code: string): void {
  assert.equal(response.response.status, status);
  assert.equal(response.body?.ok, false);
  assert.equal(response.body?.error?.code, code);
  assertSafeHeaders(response.response);
}

async function startServer(
  t: TestContext,
  plane: PublicRelayControlPlane,
  overrides: Partial<ControlHttpServerOptions> = {},
): Promise<{ readonly server: ControlHttpServer; readonly url: string }> {
  const server = new ControlHttpServer({
    host: "127.0.0.1",
    port: 0,
    allowInsecureLoopback: true,
    controlPlane: plane,
    opsAdminTokenSha256: OPS_HASH,
    now: () => NOW,
    ...overrides,
  });
  const info = await server.start();
  t.after(async () => {
    await server.close();
  });
  return { server, url: info.url };
}

test("HTTP control server enforces auth, tenant 404 isolation, query-secret rejection, and no-store", async (t) => {
  const plane = createPlane();
  const alpha = seedTenant(plane, "http-alpha");
  const beta = seedTenant(plane, "http-beta");
  const { url } = await startServer(t, plane);

  const noAuth = await requestJson(`${url}/ops/v1/accounts`);
  assertError(noAuth, 401, "unauthorized");
  const invalidOpsToken = "invalid-ops-secret-0123456789abcdef";
  const badOps = await requestJson(`${url}/ops/v1/accounts`, {
    headers: bearer(invalidOpsToken),
  });
  assertError(badOps, 401, "unauthorized");
  assert.equal(
    JSON.stringify(plane.queryOpsAudit(200)).includes(invalidOpsToken),
    false,
  );
  const accounts = await requestJson(`${url}/ops/v1/accounts`, {
    headers: bearer(OPS_TOKEN),
  });
  assert.equal(accounts.response.status, 200);
  assert.equal(accounts.body.ok, true);
  assert.equal(accounts.body.result.accounts.length, 2);
  assertSafeHeaders(accounts.response);
  const metrics = await requestJson(`${url}/metrics`, {
    headers: bearer(OPS_TOKEN),
  });
  assert.equal(metrics.response.status, 200);
  assert.equal(metrics.text.includes("sovrel_relay_control_up 1"), true);
  assertSafeHeaders(metrics.response);

  const noAccountAuth = await requestJson(`${url}/control/v1/account`);
  assertError(noAccountAuth, 401, "unauthorized");
  const invalidAccountToken = "invalid-account-secret-0123456789";
  const badAccount = await requestJson(`${url}/control/v1/account`, {
    headers: bearer(invalidAccountToken),
  });
  assertError(badAccount, 401, "unauthorized");
  const ownAccount = await requestJson(`${url}/control/v1/account`, {
    headers: bearer(alpha.adminToken),
  });
  assert.equal(ownAccount.response.status, 200);
  assert.equal(ownAccount.body.result.accountId, alpha.account.accountId);
  assertSafeHeaders(ownAccount.response);
  const ownDevices = await requestJson(`${url}/control/v1/devices`, {
    headers: bearer(alpha.adminToken),
  });
  assert.deepEqual(
    ownDevices.body.result.map((device: PublicDeviceView) => device.deviceId).sort(),
    [alpha.gateway.deviceId, alpha.mobile.deviceId].sort(),
  );
  const ownRoutes = await requestJson(`${url}/control/v1/routes`, {
    headers: bearer(alpha.adminToken),
  });
  assert.deepEqual(
    ownRoutes.body.result.map((route: PublicRouteView) => route.routeId),
    [alpha.route.routeId],
  );
  const ownPush = await requestJson(`${url}/control/v1/push-credentials`, {
    headers: bearer(alpha.adminToken),
  });
  assert.deepEqual(
    ownPush.body.result.map((push: PublicPushCredentialView) => push.credentialId),
    [alpha.push.credentialId],
  );
  const ownAudit = await requestJson(`${url}/control/v1/audit?limit=200`, {
    headers: bearer(alpha.adminToken),
  });
  assert.equal(ownAudit.response.status, 200);
  assert.ok(
    ownAudit.body.result.length > 0 &&
      ownAudit.body.result.every(
        (entry: { readonly accountId: string | null }) =>
          entry.accountId === alpha.account.accountId,
      ),
  );

  plane.suspendAccount(beta.account.accountId);
  const suspended = await requestJson(`${url}/control/v1/account`, {
    headers: bearer(beta.adminToken),
  });
  assertError(suspended, 403, "account_inactive");
  plane.resumeAccount(beta.account.accountId);
  const resumed = await requestJson(`${url}/control/v1/account`, {
    headers: bearer(beta.adminToken),
  });
  assert.equal(resumed.response.status, 200);
  assertSafeHeaders(resumed.response);

  const alphaHeaders = jsonHeaders(alpha.adminToken);
  const alphaId = alpha.account.accountId;
  const crossTenantRequests: Array<{ readonly path: string; readonly init: RequestInit }> = [
    {
      path: `/control/v1/devices/${encodeURIComponent(beta.gateway.deviceId)}/revoke`,
      init: { method: "POST", headers: bearer(alpha.adminToken) },
    },
    {
      path: `/control/v1/routes/${encodeURIComponent(beta.route.routeId)}/revoke`,
      init: { method: "POST", headers: bearer(alpha.adminToken) },
    },
    {
      path: `/control/v1/credentials/${encodeURIComponent(beta.credentialId)}`,
      init: { method: "DELETE", headers: bearer(alpha.adminToken) },
    },
    {
      path: `/control/v1/push-credentials/${encodeURIComponent(beta.mobile.deviceId)}/ios`,
      init: { method: "DELETE", headers: bearer(alpha.adminToken) },
    },
    {
      path: "/control/v1/routes",
      init: {
        method: "POST",
        headers: alphaHeaders,
        body: JSON.stringify({
          gatewayDeviceId: alpha.gateway.deviceId,
          mobileDeviceId: beta.mobile.deviceId,
        }),
      },
    },
    {
      path: `/control/v1/routes/${encodeURIComponent(beta.route.routeId)}/credentials`,
      init: {
        method: "POST",
        headers: alphaHeaders,
        body: JSON.stringify({ role: "mobile" }),
      },
    },
    {
      path: `/control/v1/routes/${encodeURIComponent(beta.route.routeId)}/credentials`,
      init: { headers: bearer(alpha.adminToken) },
    },
    {
      path: "/control/v1/push-credentials",
      init: {
        method: "POST",
        headers: alphaHeaders,
        body: JSON.stringify({
          deviceId: beta.mobile.deviceId,
          routeId: beta.route.routeId,
          platform: "ios",
          token: "cross-tenant-http-push-0123456789",
        }),
      },
    },
  ];
  for (const entry of crossTenantRequests) {
    const result = await requestJson(`${url}${entry.path}`, entry.init);
    assertError(result, 404, "not_found");
  }
  assert.equal(plane.getRouteView(beta.account.accountId, beta.route.routeId).status, "active");
  assert.equal(
    plane.listJoinCredentials(beta.account.accountId, beta.route.routeId)[0]?.status,
    "active",
  );
  assert.equal(
    plane.resolvePushCredential(beta.account.accountId, beta.mobile.deviceId, "ios")?.token,
    beta.pushToken,
  );

  const secretQuery = "SECRET_QUERY_SENTINEL_0123456789";
  const queryRequests: Array<{ readonly path: string; readonly token: string }> = [
    { path: `/control/v1/account?access_token=${secretQuery}`, token: alpha.adminToken },
    { path: `/control/v1/audit?limit=10&token=${secretQuery}`, token: alpha.adminToken },
    { path: `/ops/v1/accounts?token=${secretQuery}`, token: OPS_TOKEN },
  ];
  for (const entry of queryRequests) {
    const result = await requestJson(`${url}${entry.path}`, {
      headers: bearer(entry.token),
    });
    assertError(result, 400, "invalid_request");
    assert.equal(result.text.includes(secretQuery), false);
  }
  const healthQuery = await requestJson(`${url}/healthz?token=${secretQuery}`);
  assertError(healthQuery, 400, "invalid_request");
  assert.equal(healthQuery.text.includes(secretQuery), false);
  const queryOnPost = await requestJson(
    `${url}/control/v1/devices?api_key=${secretQuery}`,
    {
      method: "POST",
      headers: alphaHeaders,
      body: JSON.stringify({ kind: "gateway", displayName: "must-not-create" }),
    },
  );
  assertError(queryOnPost, 400, "invalid_request");
  const absolutePathSentinel = "/home/alice/private/workspace";
  const pathProbe = await requestJson(`${url}${absolutePathSentinel}`, {
    headers: bearer(alpha.adminToken),
  });
  assertError(pathProbe, 404, "not_found");
  assert.equal(JSON.stringify(plane.exportState()).includes(secretQuery), false);
  assert.equal(JSON.stringify(plane.exportState()).includes(absolutePathSentinel), false);
  assert.equal(JSON.stringify(plane.queryOpsAudit(200)).includes(absolutePathSentinel), false);
  assert.equal(JSON.stringify(plane.metrics()).includes(absolutePathSentinel), false);
  assert.equal(plane.listDevices(alphaId).length, 2);
});

test("HTTP control server rejects oversized bodies with 413 and leaves no partial account", async (t) => {
  const plane = createPlane();
  const { server, url } = await startServer(t, plane, { maxBodyBytes: 64 });
  const body = JSON.stringify({ displayName: "x".repeat(120) });
  assert.ok(Buffer.byteLength(body) > 64);

  const result = await requestJson(`${url}/ops/v1/accounts`, {
    method: "POST",
    headers: jsonHeaders(OPS_TOKEN),
    body,
  });
  assertError(result, 413, "payload_too_large");
  assert.equal(plane.listAccounts().accounts.length, 0);
  assert.equal(server.stats().payloadTooLargeResponses, 1);

  const wrongType = await requestJson(`${url}/ops/v1/accounts`, {
    method: "POST",
    headers: { ...bearer(OPS_TOKEN), "content-type": "application/jsonp" },
    body: JSON.stringify({ displayName: "wrong-media-type" }),
  });
  assertError(wrongType, 415, "unsupported_media_type");
  assert.equal(plane.listAccounts().accounts.length, 0);
});

test("HTTP control server applies IP and per-account rate limits with Retry-After", async (t) => {
  const ipPlane = createPlane();
  const ipAccount = createAccount(ipPlane, "http-ip-limit");
  const ipServer = await startServer(t, ipPlane, {
    controlRequestsPerIp: 1,
    rateWindowMs: 60_000,
  });
  const rejectedQuery = await requestJson(
    `${ipServer.url}/control/v1/account?token=rate-limit-secret`,
    { headers: bearer(ipAccount.adminToken) },
  );
  assertError(rejectedQuery, 400, "invalid_request");
  const limited = await requestJson(`${ipServer.url}/control/v1/account`, {
    headers: bearer(ipAccount.adminToken),
  });
  assertError(limited, 429, "rate_limited");
  assert.equal(limited.response.headers.get("retry-after"), "60");
  assert.equal(ipServer.server.stats().rateLimitedResponses, 1);

  const accountPlane = createPlane();
  const alpha = createAccount(accountPlane, "http-account-limit-a", 1);
  const beta = createAccount(accountPlane, "http-account-limit-b", 1);
  const accountServer = await startServer(t, accountPlane, {
    controlRequestsPerIp: 100,
    rateWindowMs: 60_000,
  });
  const alphaFirst = await requestJson(`${accountServer.url}/control/v1/account`, {
    headers: bearer(alpha.adminToken),
  });
  assert.equal(alphaFirst.response.status, 200);
  const alphaLimited = await requestJson(`${accountServer.url}/control/v1/account`, {
    headers: bearer(alpha.adminToken),
  });
  assertError(alphaLimited, 429, "rate_limited");
  assert.equal(alphaLimited.response.headers.get("retry-after"), "60");
  const betaFirst = await requestJson(`${accountServer.url}/control/v1/account`, {
    headers: bearer(beta.adminToken),
  });
  assert.equal(betaFirst.response.status, 200);
  assertSafeHeaders(betaFirst.response);
  assert.equal(accountServer.server.stats().rateLimitedResponses, 1);

  const capacityPlane = new PublicRelayControlPlane({
    now: () => NOW,
    metadataHmacKey: METADATA_KEY,
    pushEncryptionKey: PUSH_KEY,
    policy: { maxActiveCredentialsPerRoute: 1, rateWindowMs: 60_000 },
  });
  const capacityAccount = createAccount(capacityPlane, "http-capacity-limit");
  const capacityGateway = capacityPlane.registerDevice(capacityAccount.account.accountId, {
    kind: "gateway",
    displayName: "capacity-gateway",
  });
  const capacityMobile = capacityPlane.registerDevice(capacityAccount.account.accountId, {
    kind: "mobile",
    displayName: "capacity-mobile",
  });
  const capacityRoute = capacityPlane.registerRoute(capacityAccount.account.accountId, {
    gatewayDeviceId: capacityGateway.deviceId,
    mobileDeviceId: capacityMobile.deviceId,
  });
  const capacityServer = await startServer(t, capacityPlane);
  const credentialPath =
    `/control/v1/routes/${encodeURIComponent(capacityRoute.routeId)}/credentials`;
  const firstCredential = await requestJson(`${capacityServer.url}${credentialPath}`, {
    method: "POST",
    headers: jsonHeaders(capacityAccount.adminToken),
    body: JSON.stringify({ role: "gateway", ttlMs: 5_000 }),
  });
  assert.equal(firstCredential.response.status, 201);
  const capacityLimited = await requestJson(`${capacityServer.url}${credentialPath}`, {
    method: "POST",
    headers: jsonHeaders(capacityAccount.adminToken),
    body: JSON.stringify({ role: "gateway", ttlMs: 5_000 }),
  });
  assertError(capacityLimited, 429, "capacity_exceeded");
  assert.equal(Number(capacityLimited.response.headers.get("retry-after")), 5);
});

test("HTTP control server fails closed with 503 for readiness, in-flight capacity, and persistence", async (t) => {
  const plane = createPlane();
  const notReady = await startServer(t, plane, { ready: () => false });
  const readiness = await requestJson(`${notReady.url}/readyz`);
  assert.equal(readiness.response.status, 503);
  assert.deepEqual(readiness.body, { ready: false });
  assertSafeHeaders(readiness.response);

  let markEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  let release!: (ready: boolean) => void;
  const gate = new Promise<boolean>((resolve) => {
    release = resolve;
  });
  const capacity = await startServer(t, plane, {
    maxInflightRequests: 1,
    ready: async () => {
      markEntered();
      return gate;
    },
  });
  const pending = requestJson(`${capacity.url}/readyz`);
  await entered;
  const rejected = await requestJson(`${capacity.url}/healthz`);
  assertError(rejected, 503, "service_unavailable");
  assert.equal(rejected.response.headers.get("retry-after"), "1");
  release(true);
  const admitted = await pending;
  assert.equal(admitted.response.status, 200);
  assert.deepEqual(admitted.body, { ready: true });
  assert.equal(capacity.server.stats().capacityRejectedResponses, 1);
  assert.equal(capacity.server.stats().inflightRequests, 0);

  let failPersist = false;
  const persistencePlane = createPlane(() => {
    if (failPersist) throw new Error("disk full");
  });
  const account = createAccount(persistencePlane, "http-persistence");
  const persistence = await startServer(t, persistencePlane);
  failPersist = true;
  const failedWrite = await requestJson(`${persistence.url}/control/v1/devices`, {
    method: "POST",
    headers: jsonHeaders(account.adminToken),
    body: JSON.stringify({ kind: "gateway", displayName: "must-rollback" }),
  });
  assertError(failedWrite, 503, "persistence_failed");
  assert.equal(persistencePlane.listDevices(account.account.accountId).length, 0);
  assert.equal(persistencePlane.metrics().persistenceFailures, 1);
});
