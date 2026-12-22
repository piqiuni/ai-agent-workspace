import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import tls from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { AcceptanceError, requireSuccessful } from "./relay-acceptance-common.mjs";

const HOST = "127.0.0.1";

export function generateCertificate(workDir, label, run) {
  const dir = path.join(workDir, "generated", label);
  mkdirSync(dir, { recursive: true });
  const configFile = path.join(dir, "openssl.cnf");
  const certFile = path.join(dir, "fullchain.pem");
  const keyFile = path.join(dir, "privkey.pem");
  writeFileSync(
    configFile,
    [
      "[req]",
      "distinguished_name=dn",
      "x509_extensions=v3",
      "prompt=no",
      "[dn]",
      "CN=localhost",
      "[v3]",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
      "keyUsage=critical,digitalSignature,keyEncipherment",
      "extendedKeyUsage=serverAuth",
      "basicConstraints=critical,CA:TRUE",
      "",
    ].join("\n"),
    "utf8",
  );
  run(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-sha256",
      "-nodes",
      "-days",
      "2",
      "-config",
      configFile,
      "-keyout",
      keyFile,
      "-out",
      certFile,
    ],
    { timeout: 60_000 },
  );
  return {
    cert: readFileSync(certFile, "utf8"),
    key: readFileSync(keyFile, "utf8"),
    certFile,
    keyFile,
  };
}

export function pemBody(pem) {
  return pem
    .split(/\r?\n/)
    .filter((line) => line && !line.startsWith("-----"))
    .join("");
}

export function httpsJson(port, ca, requestPath, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    import("node:https").then(({ default: https }) => {
      const request = https.get(
        {
          host: HOST,
          port,
          path: requestPath,
          ca,
          servername: "localhost",
          rejectUnauthorized: true,
          timeout: timeoutMs,
        },
        (response) => {
          const chunks = [];
          let total = 0;
          response.on("data", (chunk) => {
            total += chunk.length;
            if (total <= 16_384) chunks.push(chunk);
          });
          response.on("end", () => {
            if (total > 16_384) {
              reject(new AcceptanceError(`response for ${requestPath} exceeded test limit`));
              return;
            }
            try {
              resolve({
                statusCode: response.statusCode,
                body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
              });
            } catch {
              reject(new AcceptanceError(`response for ${requestPath} was not JSON`));
            }
          });
        },
      );
      request.on("timeout", () => request.destroy(new AcceptanceError("health request timed out")));
      request.on("error", (error) => reject(error));
    });
  });
}

export async function tlsProbe(port, ca, version) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: HOST,
      port,
      servername: "localhost",
      ca,
      rejectUnauthorized: true,
      minVersion: version,
      maxVersion: version,
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new AcceptanceError(`TLS ${version} probe timed out`));
    }, 4000);
    socket.once("secureConnect", () => {
      clearTimeout(timer);
      const certificate = socket.getPeerCertificate();
      const result = {
        protocol: socket.getProtocol(),
        authorized: socket.authorized,
        san: typeof certificate.subjectaltname === "string" ? certificate.subjectaltname : "",
      };
      socket.end();
      resolve(result);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function encodeJoinFrame(role, routeId, token) {
  const route = Buffer.from(routeId, "ascii");
  const credential = Buffer.from(token, "utf8");
  const header = Buffer.alloc(12);
  Buffer.from("SRL1", "ascii").copy(header, 0);
  header.writeUInt8(1, 4);
  header.writeUInt8(role === "gateway" ? 1 : 2, 5);
  header.writeUInt16BE(0, 6);
  header.writeUInt8(route.length, 8);
  header.writeUInt8(0, 9);
  header.writeUInt16BE(credential.length, 10);
  return Buffer.concat([header, route, credential]);
}

function parseAcceptedFrame(frame, expectedRole) {
  requireSuccessful(frame.length === 36, "relay accepted frame length was invalid");
  requireSuccessful(frame.subarray(0, 4).toString("ascii") === "SRL1", "relay accepted magic was invalid");
  requireSuccessful(frame[4] === 2, "relay accepted frame type was invalid");
  requireSuccessful(frame[5] === (expectedRole === "gateway" ? 1 : 2), "relay accepted role mismatched");
  requireSuccessful(frame[8] === 0 && frame.readUInt16BE(10) === 24, "relay accepted bounds were invalid");
  return {
    connectionId: frame.subarray(12, 28).toString("hex"),
    maxFrameBytes: frame.readUInt32BE(28),
    maxQueuedBytes: frame.readUInt32BE(32),
  };
}

class RelayWsClient {
  constructor(socket, initialBuffer) {
    this.socket = socket;
    this.buffer = initialBuffer;
    this.events = [];
    this.waiters = [];
    this.closed = false;
    socket.on("data", (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.parseFrames();
    });
    socket.on("close", () => {
      if (!this.closed) {
        this.closed = true;
        this.pushEvent({ opcode: 8, payload: Buffer.alloc(0), code: null, reason: "" });
      }
    });
    socket.on("error", () => {
      /* close event carries lifecycle state */
    });
  }

  static async connect(port, ca) {
    const socket = tls.connect({
      host: HOST,
      port,
      servername: "localhost",
      ca,
      rejectUnauthorized: true,
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new AcceptanceError("WebSocket TLS connect timed out")), 4000);
      socket.once("secureConnect", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    const key = randomBytes(16).toString("base64");
    const expectedAccept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      "GET /relay/v1 HTTP/1.1\r\n" +
        `Host: localhost:${port}\r\n` +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Key: ${key}\r\n` +
        "Sec-WebSocket-Version: 13\r\n\r\n",
    );
    const handshake = await new Promise((resolve, reject) => {
      let buffer = Buffer.alloc(0);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new AcceptanceError("WebSocket upgrade timed out"));
      }, 4000);
      const onData = (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        clearTimeout(timer);
        socket.off("data", onData);
        socket.off("error", onError);
        resolve({ headers: buffer.subarray(0, end).toString("ascii"), rest: buffer.subarray(end + 4) });
      };
      const onError = (error) => {
        clearTimeout(timer);
        reject(error);
      };
      socket.on("data", onData);
      socket.once("error", onError);
    });
    requireSuccessful(handshake.headers.startsWith("HTTP/1.1 101 "), "WebSocket upgrade was rejected");
    const acceptLine = handshake.headers
      .split("\r\n")
      .find((line) => line.toLowerCase().startsWith("sec-websocket-accept:"));
    requireSuccessful(
      acceptLine?.slice(acceptLine.indexOf(":") + 1).trim() === expectedAccept,
      "WebSocket accept digest was invalid",
    );
    return new RelayWsClient(socket, handshake.rest);
  }

  pushEvent(event) {
    const waiter = this.waiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(event);
    } else {
      this.events.push(event);
    }
  }

  parseFrames() {
    while (this.buffer.length >= 2) {
      const first = this.buffer[0];
      const second = this.buffer[1];
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        length = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (length > 1_048_576) throw new AcceptanceError("WebSocket frame exceeded acceptance limit");
      let mask = null;
      if (masked) {
        if (this.buffer.length < offset + 4) return;
        mask = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.buffer.length < offset + length) return;
      const payload = Buffer.from(this.buffer.subarray(offset, offset + length));
      if (mask) {
        for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4];
      }
      this.buffer = this.buffer.subarray(offset + length);
      if (opcode === 9) {
        this.sendFrame(0x0a, payload);
        continue;
      }
      if (opcode === 8) {
        this.closed = true;
        this.pushEvent({
          opcode,
          payload,
          code: payload.length >= 2 ? payload.readUInt16BE(0) : null,
          reason: payload.length > 2 ? payload.subarray(2).toString("utf8") : "",
        });
        continue;
      }
      if (opcode === 1 || opcode === 2) this.pushEvent({ opcode, payload });
    }
  }

  sendFrame(opcode, payload) {
    if (this.closed || this.socket.destroyed) throw new AcceptanceError("WebSocket client is closed");
    const data = Buffer.from(payload);
    const mask = randomBytes(4);
    let header;
    if (data.length < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | data.length]);
    } else if (data.length <= 65_535) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(data.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(data.length), 2);
    }
    const masked = Buffer.allocUnsafe(data.length);
    for (let index = 0; index < data.length; index += 1) masked[index] = data[index] ^ mask[index % 4];
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  sendBinary(payload) {
    this.sendFrame(0x02, payload);
  }

  sendJoin(role, routeId, token) {
    this.sendBinary(encodeJoinFrame(role, routeId, token));
  }

  nextEvent(timeoutMs = 4000) {
    const buffered = this.events.shift();
    if (buffered) return Promise.resolve(buffered);
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        timer: setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new AcceptanceError("WebSocket event timed out"));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  async close() {
    if (!this.closed) {
      try {
        const code = Buffer.alloc(2);
        code.writeUInt16BE(1000);
        this.sendFrame(0x08, code);
      } catch {
        /* already closing */
      }
    }
    await Promise.race([
      new Promise((resolve) => {
        if (this.socket.destroyed) resolve();
        else this.socket.once("close", resolve);
      }),
      delay(500),
    ]);
    this.socket.destroy();
  }
}

export async function expectRejectedJoin(port, ca, routeId, wrongToken) {
  const client = await RelayWsClient.connect(port, ca);
  try {
    client.sendJoin("gateway", routeId, wrongToken);
    const event = await client.nextEvent();
    requireSuccessful(event.opcode === 8, "invalid token did not close the WebSocket");
    requireSuccessful(event.code === 4001 && event.reason === "join_rejected", "invalid token close was unexpected");
  } finally {
    await client.close();
  }
}

export async function forwardRoundTrip(port, ca, route, outbound, reply) {
  const gateway = await RelayWsClient.connect(port, ca);
  let mobile;
  try {
    gateway.sendJoin("gateway", route.routeId, route.gatewayToken);
    const gatewayAccepted = await gateway.nextEvent();
    requireSuccessful(gatewayAccepted.opcode === 2, "gateway join was not accepted");
    parseAcceptedFrame(gatewayAccepted.payload, "gateway");

    mobile = await RelayWsClient.connect(port, ca);
    mobile.sendJoin("mobile", route.routeId, route.mobileToken);
    const mobileAccepted = await mobile.nextEvent();
    requireSuccessful(mobileAccepted.opcode === 2, "mobile join was not accepted");
    parseAcceptedFrame(mobileAccepted.payload, "mobile");

    gateway.sendBinary(outbound);
    const receivedByMobile = await mobile.nextEvent();
    requireSuccessful(
      receivedByMobile.opcode === 2 && receivedByMobile.payload.equals(outbound),
      "gateway frame was not forwarded unchanged",
    );
    mobile.sendBinary(reply);
    const receivedByGateway = await gateway.nextEvent();
    requireSuccessful(
      receivedByGateway.opcode === 2 && receivedByGateway.payload.equals(reply),
      "mobile frame was not forwarded unchanged",
    );
  } finally {
    await mobile?.close();
    await gateway.close();
    await delay(100);
  }
}
