import assert from "node:assert/strict";
import test from "node:test";

import type { Host, ServiceInfo } from "../src/lib/api";
import {
  describeServicePreview,
  resolveExternalPreviewTarget,
} from "../src/lib/servicePreview";

function host(overrides: Partial<Host> = {}): Host {
  return {
    id: "host-1",
    name: "Local preview",
    kind: "local",
    status: "online",
    lastSeenAt: null,
    error: null,
    serverVersion: null,
    ...overrides,
  };
}

function service(overrides: Partial<ServiceInfo> = {}): ServiceInfo {
  return {
    id: "service-1",
    hostLabel: "abc123",
    token: "token",
    hostId: "host-1",
    port: 5173,
    label: "Vite preview",
    url: "/svc/service-1/",
    publicUrl: null,
    createdAt: 1,
    lastUsedAt: null,
    ...overrides,
  };
}

test("path-prefix preview keeps the Hub URL and Vite base", () => {
  const preview = describeServicePreview(service(), host());

  assert.equal(preview.mode, "path-prefix");
  assert.equal(preview.previewUrl, "/svc/service-1/");
  assert.equal(preview.displayUrl, "/svc/service-1/");
  assert.equal(preview.navigable, true);
  assert.equal(preview.viteBase, "/svc/service-1/");
  assert.equal(preview.wsSupported, true);
  assert.equal(
    preview.warnings[0],
    "Shares the Hub origin: same-origin storage and Hub APIs are not isolated, and application cookies are not forwarded.",
  );
});

test("hostname preview uses the public URL and host-only cookies", () => {
  const preview = describeServicePreview(
    service({ publicUrl: "https://abc123.example.test/?token=secret" }),
    host({ kind: "ssh" }),
  );

  assert.equal(preview.mode, "hostname");
  assert.equal(preview.previewUrl, "https://abc123.example.test/?token=secret");
  assert.equal(preview.displayUrl, "https://abc123.example.test/");
  assert.equal(preview.navigable, true);
  assert.equal(preview.viteBase, null);
  assert.equal(preview.wsSupported, false);
  assert.equal(
    preview.warnings[0],
    "Uses a dedicated service subdomain; only host-scoped application cookies are forwarded.",
  );
  assert.match(preview.warnings[1], /local and agent Hosts only/);
});

test("agent Hosts support WebSocket HMR while SSH Hosts do not", () => {
  assert.equal(describeServicePreview(service(), host({ kind: "agent" })).wsSupported, true);
  assert.equal(describeServicePreview(service(), host({ kind: "ssh" })).wsSupported, false);
  assert.equal(describeServicePreview(service(), host({ kind: "ssh" })).viteBase, null);
  assert.equal(
    describeServicePreview(service(), host({ kind: "local", enabled: false })).wsSupported,
    false,
  );
});

test("managed SSH transport does not widen browser WebSocket/HMR support", () => {
  const preview = describeServicePreview(
    service(),
    host({ kind: "ssh", codexSshTransport: "managed-websocket" }),
  );

  assert.equal(preview.wsSupported, false);
  assert.equal(preview.viteBase, null);
  assert.match(preview.warnings.join(" "), /local and agent Hosts only/);
});

test("disabled Hosts add an explicit failure warning", () => {
  const preview = describeServicePreview(service(), host({ enabled: false }));

  assert.match(preview.warnings.join(" "), /Host is disabled/);
  assert.equal(preview.navigable, false);
  assert.equal(preview.viteBase, null);
});

test("invalid hostname and path-prefix URLs are not navigable", () => {
  const wrongHost = describeServicePreview(
    service({ publicUrl: "https://other.example.test/?token=secret" }),
    host(),
  );
  assert.equal(wrongHost.navigable, false);
  assert.equal(wrongHost.previewUrl, "");

  const wrongPath = describeServicePreview(service({ url: "/elsewhere/" }), host());
  assert.equal(wrongPath.navigable, false);
});

test("resolveExternalPreviewTarget opens loopback directly in native shell for local hosts", () => {
  const nativeLocal = resolveExternalPreviewTarget(
    service({ port: 3000 }),
    host({ kind: "local" }),
    "http://127.0.0.1:8060",
    true,
  );
  assert.deepEqual(nativeLocal, {
    url: "http://127.0.0.1:3000/",
    displayUrl: "http://127.0.0.1:3000/",
    isDirectLocal: true,
  });

  const browserLocal = resolveExternalPreviewTarget(
    service({ port: 3000 }),
    host({ kind: "local" }),
    "http://127.0.0.1:8060",
    false,
  );
  assert.deepEqual(browserLocal, {
    url: "http://127.0.0.1:8060/svc/service-1/",
    displayUrl: "http://127.0.0.1:8060/svc/service-1/",
    isDirectLocal: false,
  });

  const hosted = resolveExternalPreviewTarget(
    service({ publicUrl: "https://abc123.example.test/?token=secret" }),
    host({ kind: "local" }),
    "http://127.0.0.1:8060",
    true,
  );
  assert.deepEqual(hosted, {
    url: "https://abc123.example.test/?token=secret",
    displayUrl: "https://abc123.example.test/",
    isDirectLocal: false,
  });

  const disabled = resolveExternalPreviewTarget(
    service({ port: 3000 }),
    host({ kind: "local", enabled: false }),
    "http://127.0.0.1:8060",
    true,
  );
  assert.equal(disabled.url, "");
});
