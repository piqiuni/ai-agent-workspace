import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import type { Server } from "node:net";
import test from "node:test";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

class FixtureListener extends EventEmitter {
  listening = false;
  closed = false;

  constructor(private readonly port: number) {
    super();
  }

  listen(port: number, host: string): this {
    assert.equal(port, 0);
    assert.equal(host, "127.0.0.1");
    this.listening = true;
    queueMicrotask(() => this.emit("listening"));
    return this;
  }

  address() {
    return { port: this.port, address: "127.0.0.1", family: "IPv4" };
  }

  close(callback: (error?: Error) => void): this {
    assert.equal(this.listening, true);
    // Deliberately defer completion to catch retries before close has finished.
    queueMicrotask(() => {
      this.listening = false;
      this.closed = true;
      callback();
    });
    return this;
  }

  asServer(): Server {
    return this as unknown as Server;
  }
}

test("Fetch-blocked ports stay reserved during retry and close before returning", async () => {
  const blocked = new FixtureListener(10080);
  const compatible = new FixtureListener(10081);
  let created = 0;
  const result = await listenOnEphemeralPort(() => {
    created += 1;
    if (created === 1) return blocked.asServer();
    assert.equal(blocked.closed, false);
    assert.equal(blocked.listening, true);
    return compatible.asServer();
  });
  assert.equal(created, 2);
  assert.equal(result.server, compatible.asServer());
  assert.equal(result.port, 10081);
  assert.equal(result.url, "http://127.0.0.1:10081");
  assert.equal(blocked.closed, true);
  assert.equal(compatible.closed, false);
  await new Promise<void>((resolve) => compatible.close(() => resolve()));
});

test("compatible range boundaries return the listener without retry", async () => {
  for (const port of [2, 80, 443, 10079, 10081, 65535]) {
    const listener = new FixtureListener(port);
    let created = 0;
    const result = await listenOnEphemeralPort(() => {
      created += 1;
      return listener.asServer();
    });
    assert.equal(created, 1);
    assert.equal(result.port, port);
    assert.equal(listener.closed, false);
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
});

test("blocked-port exhaustion is bounded and closes every listener", async () => {
  const listeners: FixtureListener[] = [];
  await assert.rejects(
    listenOnEphemeralPort(() => {
      assert.ok(listeners.every((listener) => !listener.closed && listener.listening));
      const listener = new FixtureListener(6667);
      listeners.push(listener);
      return listener.asServer();
    }, { attempts: 3 }),
    /after 3 attempts: Error: .*Fetch-blocked address: port 6667/,
  );
  assert.equal(listeners.length, 3);
  assert.ok(listeners.every((listener) => listener.closed && !listener.listening));
});

test("holding a rejected port prevents allocator reuse until a safe port is found", async () => {
  const blocked = new FixtureListener(6669);
  const safe = new FixtureListener(49152);
  let attempts = 0;
  const result = await listenOnEphemeralPort(() => {
    attempts += 1;
    // Simulate an allocator that reuses a released blocked port immediately.
    return attempts === 1 || !blocked.listening ? blocked.asServer() : safe.asServer();
  });
  assert.equal(attempts, 2);
  assert.equal(result.port, 49152);
  assert.equal(blocked.closed, true);
  await new Promise<void>((resolve) => safe.close(() => resolve()));
});

test("invalid numeric ports still fail and close the listener", async () => {
  for (const port of [0, -1, 65536, 1.5, NaN]) {
    const listener = new FixtureListener(port);
    await assert.rejects(
      listenOnEphemeralPort(() => listener.asServer(), { attempts: 1 }),
      /after 1 attempts: Error: .*invalid or Fetch-blocked address/,
    );
    assert.equal(listener.closed, true);
    assert.equal(listener.listening, false);
  }
});

test("real ephemeral HTTP listeners remain accessible with built-in fetch", async () => {
  const { server, url } = await listenOnEphemeralPort(() =>
    createServer((_request, response) => response.end("ready")),
  );
  try {
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "ready");
  } finally {
    const closed = once(server, "close");
    server.close();
    await closed;
  }
  assert.equal(server.listening, false);
});
