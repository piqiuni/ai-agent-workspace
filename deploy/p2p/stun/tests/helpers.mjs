import assert from "node:assert/strict";
import dgram from "node:dgram";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const stunDir = path.resolve(here, "..");
export const repoRoot = path.resolve(here, "../../../..");
export const configExamplePath = path.join(stunDir, "config.example.json");

export function readConfigExample() {
  return JSON.parse(readFileSync(configExamplePath, "utf8"));
}

export async function freeTcpPort(host = "127.0.0.1") {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return address.port;
}

export async function freeUdpPort(family, host) {
  const socket = dgram.createSocket({
    type: family === "ipv4" ? "udp4" : "udp6",
    ipv6Only: family === "ipv6",
  });
  await new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(0, host, resolve);
  });
  const address = socket.address();
  assert.ok(address && typeof address === "object");
  await new Promise((resolve) => socket.close(resolve));
  return address.port;
}

export async function ipv6LoopbackAvailable() {
  try {
    const port = await freeUdpPort("ipv6", "::1");
    return Number.isInteger(port);
  } catch {
    return false;
  }
}

export function buildAttribute(type, value) {
  const paddedLength = (value.length + 3) & ~3;
  const attribute = Buffer.alloc(4 + paddedLength);
  attribute.writeUInt16BE(type, 0);
  attribute.writeUInt16BE(value.length, 2);
  value.copy(attribute, 4);
  return attribute;
}

export function buildMessage(messageType, transactionId = randomBytes(12), attributes = []) {
  const body = Buffer.concat(attributes);
  const message = Buffer.alloc(20 + body.length);
  message.writeUInt16BE(messageType, 0);
  message.writeUInt16BE(body.length, 2);
  message.writeUInt32BE(0x2112a442, 4);
  transactionId.copy(message, 8);
  body.copy(message, 20);
  return { transactionId, message };
}

export function buildBindingRequest(transactionId, attributes = []) {
  return buildMessage(0x0001, transactionId, attributes).message;
}

export function buildBindingRequestWithDefaults(attributes = []) {
  return buildMessage(0x0001, randomBytes(12), attributes);
}

function formatIpv6(bytes) {
  const groups = [];
  for (let index = 0; index < 16; index += 2) {
    groups.push(bytes.readUInt16BE(index).toString(16));
  }
  let bestStart = -1;
  let bestLength = 0;
  for (let index = 0; index < groups.length; ) {
    if (groups[index] !== "0") {
      index += 1;
      continue;
    }
    let end = index;
    while (end < groups.length && groups[end] === "0") end += 1;
    if (end - index > bestLength) {
      bestStart = index;
      bestLength = end - index;
    }
    index = end;
  }
  if (bestLength < 2) return groups.join(":");
  const left = groups.slice(0, bestStart).join(":");
  const right = groups.slice(bestStart + bestLength).join(":");
  return `${left}::${right}`;
}

export function decodeBindingResponse(response) {
  assert.ok(Buffer.isBuffer(response));
  assert.ok(response.length >= 32);
  assert.equal(response.readUInt16BE(0), 0x0101);
  assert.equal(response.readUInt32BE(4), 0x2112a442);
  assert.equal(response.readUInt16BE(20), 0x0020);
  const valueLength = response.readUInt16BE(22);
  assert.equal(response.length, 20 + 4 + valueLength);
  assert.equal(response[24], 0);
  const familyCode = response[25];
  const port = response.readUInt16BE(26) ^ 0x2112;
  const mask = Buffer.alloc(16);
  mask.writeUInt32BE(0x2112a442, 0);
  response.subarray(8, 20).copy(mask, 4);
  const encodedAddress = response.subarray(28);
  const decoded = Buffer.alloc(encodedAddress.length);
  for (let index = 0; index < encodedAddress.length; index += 1) {
    decoded[index] = encodedAddress[index] ^ mask[index];
  }
  if (familyCode === 1) {
    assert.equal(decoded.length, 4);
    assert.equal(valueLength, 8);
    return {
      family: "ipv4",
      port,
      address: Array.from(decoded).join("."),
      transactionId: response.subarray(8, 20),
    };
  }
  assert.equal(familyCode, 2);
  assert.equal(decoded.length, 16);
  assert.equal(valueLength, 20);
  return {
    family: "ipv6",
    port,
    address: formatIpv6(decoded),
    transactionId: response.subarray(8, 20),
  };
}

export async function createUdpClient(family = "ipv4") {
  const socket = dgram.createSocket({
    type: family === "ipv4" ? "udp4" : "udp6",
    ipv6Only: family === "ipv6",
  });
  const host = family === "ipv4" ? "127.0.0.1" : "::1";
  await new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(0, host, resolve);
  });
  const address = socket.address();
  assert.ok(address && typeof address === "object");
  return {
    socket,
    host,
    port: address.port,
    async exchange(payload, targetHost, targetPort, timeoutMs = 250) {
      return new Promise((resolve) => {
        let finished = false;
        const finish = (value) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          socket.off("message", onMessage);
          socket.off("error", onError);
          resolve(value);
        };
        const timer = setTimeout(() => finish(null), timeoutMs);
        const onMessage = (message, rinfo) => finish({ message, rinfo });
        const onError = (error) => finish({ error });
        socket.on("message", onMessage);
        socket.once("error", onError);
        socket.send(payload, targetPort, targetHost, (error) => {
          if (error) finish({ error });
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        try {
          socket.close(resolve);
        } catch {
          resolve();
        }
      });
    },
  };
}

export function httpRequest(host, port, pathname, { method = "GET" } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host,
        port,
        path: pathname,
        method,
        agent: false,
        headers: { Connection: "close" },
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // Plain Prometheus text is also expected.
          }
          resolve({ status: response.statusCode, headers: response.headers, text, json });
        });
      },
    );
    request.setTimeout(1500, () => request.destroy(new Error("timeout")));
    request.on("error", reject);
    request.end();
  });
}

export async function waitForReady(config, timeoutMs = 3000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const response = await httpRequest(config.health.host, config.health.port, "/readyz");
      if (response.status === 200 && response.json?.ready === true) return;
    } catch {
      // The service may still be starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("service did not become ready");
}

export async function waitForMetric(config, metric, atLeast, timeoutMs = 2000) {
  const pattern = new RegExp(`^${metric.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} (\\d+)$`, "m");
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const response = await httpRequest(config.health.host, config.health.port, "/metrics");
    const match = response.text.match(pattern);
    if (match && Number(match[1]) >= atLeast) return Number(match[1]);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`metric did not reach ${atLeast}: ${metric}`);
}
