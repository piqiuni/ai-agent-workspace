import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import test from "node:test";
import type { HostRow } from "../src/db.js";
import {
  fetchService,
  probeLoopbackPort,
  probeServiceStatus,
  type ServiceRecord,
} from "../src/services.js";

async function allocateClosedPort(): Promise<number> {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function localHostRow(): HostRow {
  return {
    id: "host-local-1",
    userId: "user-1",
    name: "Local",
    config: { kind: "local" },
    createdAt: 1,
    updatedAt: 1,
  };
}

function serviceRecord(port: number): ServiceRecord {
  return {
    id: "svc-test-1",
    hostLabel: "abc123",
    token: "tok-1",
    userId: "user-1",
    hostId: "host-local-1",
    port,
    label: "Test App",
    createdAt: 1,
    lastUsedAt: null,
  };
}

test("probeLoopbackPort reports listening on active server and unreachable on closed port", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("hello-service");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const openPort = address.port;

  try {
    const openResult = await probeLoopbackPort(openPort);
    assert.equal(openResult.reachable, true);
    assert.equal(openResult.host, "127.0.0.1");
    assert.ok(typeof openResult.latencyMs === "number" && openResult.latencyMs >= 0);

    const status = await probeServiceStatus("user-1", localHostRow(), serviceRecord(openPort));
    assert.equal(status.reachable, true);
    assert.equal(status.state, "listening");
    assert.equal(status.port, openPort);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const closedPort = await allocateClosedPort();
  const closedResult = await probeLoopbackPort(closedPort, 400);
  assert.equal(closedResult.reachable, false);
  assert.equal(closedResult.latencyMs, null);

  const closedStatus = await probeServiceStatus("user-1", localHostRow(), serviceRecord(closedPort));
  assert.equal(closedStatus.reachable, false);
  assert.equal(closedStatus.state, "unreachable");
  assert.match(closedStatus.detail, new RegExp(String(closedPort)));
});

test("fetchService proxies local Host directly over loopback and fails clearly when port is closed", async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, {
      "content-type": "text/plain; charset=utf-8",
      "x-seen-host": String(req.headers.host ?? ""),
    });
    res.end(`ok:${req.url}`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const openPort = address.port;

  try {
    const response = await fetchService("user-1", localHostRow(), serviceRecord(openPort), {
      method: "GET",
      path: "/hello?x=1",
      headers: {},
      body: null,
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.toString("utf8"), "ok:/hello?x=1");
    assert.ok(
      response.headers.some(
        ([k, v]) => k.toLowerCase() === "x-seen-host" && v === `localhost:${openPort}`,
      ),
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const closedPort = await allocateClosedPort();
  await assert.rejects(
    () =>
      fetchService("user-1", localHostRow(), serviceRecord(closedPort), {
        method: "GET",
        path: "/",
        headers: {},
        body: null,
      }),
    /connection refused/i,
  );
});
