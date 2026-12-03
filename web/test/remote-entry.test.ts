import assert from "node:assert/strict";
import test from "node:test";

import {
  api,
  configureHubClient,
  createHubClient,
  type RemoteEntryDescriptor,
} from "../src/lib/api";
import {
  describeRemoteEntryView,
  deploymentModeLabel,
  exposureLabel,
} from "../src/lib/remoteEntry";

function descriptor(
  overrides: Partial<RemoteEntryDescriptor> = {},
): RemoteEntryDescriptor {
  return {
    revision: "remote-entry-v2",
    readOnly: true,
    gateway: { host: "127.0.0.1", port: 8060, exposure: "loopback" },
    boundary: {
      deploymentMode: "loopback",
      bindMode: "loopback",
      scheme: "http",
      forwardedProto: null,
      trustedProxies: false,
      csrfEnforced: false,
      cspSet: false,
      secureCookie: false,
    },
    entrypoints: { browser: "same_spa", mobile: "responsive_same_spa" },
    session: {
      cookieName: "ch_session",
      httpOnly: true,
      sameSite: "lax",
      secure: false,
      ttlSeconds: 3600,
    },
    headers: {
      referrerPolicy: "no-referrer",
      frameOptions: "SAMEORIGIN",
      contentTypeOptions: "nosniff",
    },
    csrf: { status: "not_enforced", detail: "No CSRF token." },
    csp: { status: "not_set", detail: "No CSP header." },
    relay: { status: "not_configured", detail: "No Relay." },
    warnings: ["The session cookie is not marked Secure."],
    ...overrides,
  };
}

test("remote entry labels exposure and security posture without claiming enforcement", () => {
  assert.equal(exposureLabel("loopback"), "loopback only");
  assert.equal(exposureLabel("all_interfaces"), "all interfaces");
  assert.equal(exposureLabel("specific_address"), "specific address");
  assert.equal(deploymentModeLabel("loopback"), "Loopback dev");
  assert.equal(deploymentModeLabel("lan-http"), "LAN HTTP");
  assert.equal(deploymentModeLabel("https-proxy"), "HTTPS proxy");
  assert.equal(deploymentModeLabel("tunnel"), "TLS tunnel");
  assert.equal(deploymentModeLabel("unknown"), "Unknown");

  const view = describeRemoteEntryView(descriptor());
  assert.deepEqual(
    view.rows.map((row) => row.label),
    ["Bind", "Exposure", "Entry", "Scheme", "Session", "CSRF", "CSP", "Relay"],
  );
  assert.equal(view.rows[0]?.value, "127.0.0.1:8060");
  assert.equal(view.rows[1]?.value, "loopback only");
  assert.equal(view.rows[2]?.value, "Loopback dev");
  assert.equal(view.rows[3]?.value, "http (direct)");
  assert.equal(view.rows[4]?.value, "ch_session | HttpOnly | SameSite=lax | not Secure");
  assert.equal(view.rows[5]?.value, "not enforced");
  assert.equal(view.rows[6]?.value, "not set");
  assert.equal(view.rows[7]?.value, "not configured");
  assert.equal(view.rows[1]?.tone, "ok");
  assert.equal(view.rows[2]?.tone, "ok");
  assert.equal(view.rows[4]?.tone, "warn");
  assert.match(view.action, /reverse proxy or tunnel/);
  assert.equal(view.warnings.length, 1);

  const publicBind = describeRemoteEntryView(
    descriptor({
      gateway: { host: "0.0.0.0", port: 8060, exposure: "all_interfaces" },
      boundary: {
        deploymentMode: "lan-http",
        bindMode: "non-loopback",
        scheme: "http",
        forwardedProto: null,
        trustedProxies: false,
        csrfEnforced: true,
        cspSet: true,
        secureCookie: false,
      },
    }),
  );
  assert.equal(publicBind.rows[1]?.value, "all interfaces");
  assert.equal(publicBind.rows[1]?.tone, "warn");
  assert.equal(publicBind.rows[2]?.value, "LAN HTTP");
  assert.equal(publicBind.rows[2]?.tone, "warn");
  assert.match(publicBind.action, /trusted network/);
});

test("HubClient reads the authenticated remote entry descriptor", async () => {
  const calls: string[] = [];
  configureHubClient(
    createHubClient({
      fetcher: async (url) => {
        calls.push(String(url));
        return new Response(JSON.stringify(descriptor()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    }),
  );
  const result = await api.remoteEntry();
  assert.deepEqual(calls, ["/api/auth/remote-entry"]);
  assert.equal(result.readOnly, true);
  configureHubClient(createHubClient());
});
