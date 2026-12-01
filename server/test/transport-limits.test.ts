import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import zlib from "node:zlib";
import { WebSocket } from "ws";
import {
  AGENT_HEARTBEAT_INTERVAL_MS,
  bindAgentSocketLifecycle,
  createBufferedBodyMiddleware,
  gunzipLimited,
  MAX_BUFFERED_HTTP_BODY_BYTES,
  MAX_GUNZIP_OUTPUT_BYTES,
} from "../src/transportLimits.js";

class FakeRequest extends EventEmitter {
  headers: Record<string, string>;
  body?: unknown;
  paused = false;
  destroyed = false;

  constructor(headers: Record<string, string>) {
    super();
    this.headers = headers;
  }

  pause(): void {
    this.paused = true;
  }

  destroy(): void {
    this.destroyed = true;
  }
}

class FakeResponse extends EventEmitter {
  statusCode = 200;
  payload: unknown;

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  json(payload: unknown): this {
    this.payload = payload;
    this.emit("finish");
    this.emit("close");
    return this;
  }
}

interface FakeSocket extends EventEmitter {
  readyState: number;
  sent: string[];
  send(data: string): void;
}

function fakeSocket(): FakeSocket {
  const socket = new EventEmitter() as FakeSocket;
  socket.readyState = WebSocket.OPEN;
  socket.sent = [];
  socket.send = (data: string) => socket.sent.push(data);
  return socket;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("transport limits use 32 MiB caps", () => {
  assert.equal(MAX_BUFFERED_HTTP_BODY_BYTES, 32 * 1024 * 1024);
  assert.equal(MAX_GUNZIP_OUTPUT_BYTES, 32 * 1024 * 1024);
  assert.equal(AGENT_HEARTBEAT_INTERVAL_MS, 15_000);
});

test("buffered body middleware rejects oversized multipart bodies", () => {
  const middleware = createBufferedBodyMiddleware(16);
  const req = new FakeRequest({ "content-type": "multipart/form-data; boundary=x" });
  const res = new FakeResponse();
  let nextCalls = 0;
  middleware(req as never, res as never, () => {
    nextCalls += 1;
  });

  req.emit("data", Buffer.alloc(10));
  req.emit("data", Buffer.alloc(7));

  assert.equal(res.statusCode, 413);
  assert.deepEqual(res.payload, {
    error: "payload too large",
    code: "payload_too_large",
  });
  assert.equal(req.paused, true);
  assert.equal(req.destroyed, true);
  assert.equal(nextCalls, 0);
});

test("buffered body middleware rejects gzip bodies that inflate past the cap", () => {
  const middleware = createBufferedBodyMiddleware(20_000, 4_096);
  const req = new FakeRequest({
    "content-type": "application/json",
    "content-encoding": "gzip",
  });
  const res = new FakeResponse();
  let nextCalls = 0;
  middleware(req as never, res as never, () => {
    nextCalls += 1;
  });

  req.emit("data", zlib.gzipSync(Buffer.alloc(8_192, 0x61)));
  req.emit("end");

  assert.equal(res.statusCode, 413);
  assert.equal(req.paused, true);
  assert.equal(req.destroyed, true);
  assert.equal(nextCalls, 0);
});

test("buffered body middleware still passes normal multipart bodies through", () => {
  const middleware = createBufferedBodyMiddleware(1_024);
  const req = new FakeRequest({ "content-type": "multipart/form-data; boundary=x" });
  const res = new FakeResponse();
  let nextCalls = 0;
  middleware(req as never, res as never, () => {
    nextCalls += 1;
  });

  req.emit("data", Buffer.from("file-body"));
  req.emit("end");

  assert.equal(nextCalls, 1);
  assert.deepEqual(req.body, Buffer.from("file-body"));
  assert.equal(req.destroyed, false);
});

test("gunzip output above maxOutputLength is rejected without buffering it", () => {
  const compressed = zlib.gzipSync(Buffer.alloc(2 * 1024 * 1024, 0x62));
  const result = gunzipLimited(compressed, 1_024);

  assert.equal(result.ok, false);
  assert.equal(result.code, "too_large");
});

test("gunzip below the cap still decodes", () => {
  const compressed = zlib.gzipSync(Buffer.from("hello"));
  const result = gunzipLimited(compressed, 1_024);

  assert.equal(result.ok, true);
  assert.equal(result.body.toString("utf8"), "hello");
});

test("heartbeat stops after close and error without duplicate cleanup", async () => {
  const socket = fakeSocket();
  let drops = 0;
  bindAgentSocketLifecycle(socket, () => {
    drops += 1;
  }, 10);

  await wait(35);
  const sentBeforeClose = socket.sent.length;
  assert.ok(sentBeforeClose >= 2);
  assert.ok(socket.sent.every((frame) => JSON.parse(frame).t === "ping"));

  socket.emit("close");
  await wait(30);
  assert.equal(socket.sent.length, sentBeforeClose);
  assert.equal(drops, 1);

  socket.emit("error");
  await wait(30);
  assert.equal(socket.sent.length, sentBeforeClose);
  assert.equal(drops, 1);
});

test("heartbeat does not send while the socket is not open", async () => {
  const socket = fakeSocket();
  socket.readyState = WebSocket.CLOSING;
  let drops = 0;
  bindAgentSocketLifecycle(socket, () => {
    drops += 1;
  }, 10);

  await wait(35);

  assert.equal(socket.sent.length, 0);
  assert.equal(drops, 0);
});
