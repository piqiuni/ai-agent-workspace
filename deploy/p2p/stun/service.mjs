import dgram from "node:dgram";
import http from "node:http";

import { parseStunConfig } from "./config.mjs";
import {
  classifyStunDatagram,
  encodeBindingResponse,
  sourceIdentity,
} from "./protocol.mjs";
import { StunRateLimiter } from "./rateLimiter.mjs";

const DROP_REASONS = ["malformed", "unsupported", "oversized", "rate_limited", "amplification"];
const RATE_LIMIT_SCOPES = ["global", "source", "source_table_full"];
const STABLE_SOCKET_ERRORS = new Set([
  "EACCES",
  "EADDRINUSE",
  "EMFILE",
  "ENETDOWN",
  "ENETUNREACH",
  "ENOBUFS",
]);

export class StunServiceError extends Error {
  constructor(code) {
    super(code);
    this.name = "StunServiceError";
    this.code = code;
  }
}

function stableSocketError(error) {
  return error && typeof error === "object" && STABLE_SOCKET_ERRORS.has(error.code)
    ? error.code
    : "socket_error";
}

function sendJson(response, statusCode, payload, extraHeaders = {}) {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
  response.writeHead(statusCode, {
    "Cache-Control": "no-store",
    Connection: "close",
    "Content-Length": body.length,
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  response.end(body);
}

export class StunService {
  constructor({ config, log = null, now = () => Date.now(), onFatal = null }) {
    this.config = parseStunConfig(config);
    this.log = log;
    this.now = now;
    this.onFatal = onFatal;
    this.limiter = new StunRateLimiter(this.config.limits);
    this.udpSockets = [];
    this.healthServer = null;
    this.limiterCleanupTimer = null;
    this.stopping = false;
    this.fatalError = null;
    this.fatalReported = false;
    this.counters = {
      datagramsReceived: 0,
      bytesReceived: 0,
      bindingRequests: 0,
      responsesSent: 0,
      bytesSent: 0,
      sendErrors: 0,
      socketErrors: 0,
      dropped: Object.fromEntries(DROP_REASONS.map((reason) => [reason, 0])),
      rateLimited: Object.fromEntries(RATE_LIMIT_SCOPES.map((scope) => [scope, 0])),
    };
  }

  reportFatal(code, family = null) {
    this.fatalError = code;
    if (this.fatalReported) return;
    this.fatalReported = true;
    this.log?.("error", "stun_runtime_failed", family ? { code, family } : { code });
    this.onFatal?.();
  }

  async bindUdpListener(listener) {
    const socket = dgram.createSocket({
      type: listener.family === "ipv4" ? "udp4" : "udp6",
      reuseAddr: false,
      ipv6Only: listener.family === "ipv6",
    });
    let bound = false;

    socket.on("message", (datagram, rinfo) => {
      this.handleDatagram(socket, datagram, rinfo, listener.family);
    });
    socket.on("error", (error) => {
      if (!bound) return;
      this.counters.socketErrors += 1;
      this.reportFatal(stableSocketError(error), listener.family);
    });

    try {
      await new Promise((resolve, reject) => {
        const onBindError = () => {
          reject(new StunServiceError("udp_bind_failed"));
        };
        socket.once("error", onBindError);
        socket.bind(listener.port, listener.host, () => {
          socket.off("error", onBindError);
          bound = true;
          resolve();
        });
      });
      return socket;
    } catch (error) {
      try {
        socket.close();
      } catch {
        // The socket may not have reached the bound state.
      }
      throw error instanceof StunServiceError
        ? error
        : new StunServiceError("udp_bind_failed");
    }
  }

  async bindHealthServer() {
    const server = http.createServer((request, response) => {
      try {
        this.handleHealthRequest(request, response);
      } catch {
        if (!response.headersSent) {
          sendJson(response, 500, { error: "internal_error" });
        } else {
          response.destroy();
        }
      }
    });
    server.headersTimeout = 2000;
    server.requestTimeout = 2000;
    server.keepAliveTimeout = 1000;
    server.on("clientError", (_error, socket) => socket.destroy());

    try {
      await new Promise((resolve, reject) => {
        const onBindError = () => reject(new StunServiceError("health_bind_failed"));
        server.once("error", onBindError);
        server.listen(this.config.health.port, this.config.health.host, () => {
          server.off("error", onBindError);
          resolve();
        });
      });
      server.on("error", (error) => {
        this.counters.socketErrors += 1;
        this.reportFatal(stableSocketError(error));
      });
      return server;
    } catch (error) {
      try {
        server.close();
      } catch {
        // The server may not have reached the listening state.
      }
      throw error instanceof StunServiceError
        ? error
        : new StunServiceError("health_bind_failed");
    }
  }

  async start() {
    if (this.stopping || this.udpSockets.length > 0 || this.healthServer) {
      throw new StunServiceError("already_started");
    }

    try {
      for (const listener of this.config.listeners) {
        this.udpSockets.push(await this.bindUdpListener(listener));
      }
      this.healthServer = await this.bindHealthServer();
      this.limiterCleanupTimer = setInterval(() => {
        this.limiter.sweep(this.now(), true);
      }, this.limiter.sweepIntervalMs);
      this.limiterCleanupTimer.unref?.();
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  isReady() {
    return (
      !this.stopping &&
      this.fatalError === null &&
      this.healthServer?.listening === true &&
      this.udpSockets.length === this.config.listeners.length
    );
  }

  recordDrop(reason) {
    this.counters.dropped[reason] += 1;
  }

  handleDatagram(socket, datagram, rinfo, family) {
    this.counters.datagramsReceived += 1;
    this.counters.bytesReceived += datagram.length;

    let sourceKey;
    try {
      sourceKey = sourceIdentity(rinfo.address);
    } catch {
      this.recordDrop("malformed");
      return;
    }

    const rate = this.limiter.allow(sourceKey, this.now());
    if (!rate.allowed) {
      this.recordDrop("rate_limited");
      this.counters.rateLimited[rate.scope] += 1;
      return;
    }

    const classified = classifyStunDatagram(datagram, this.config.amplification);
    if (classified.kind !== "binding") {
      this.recordDrop(classified.reason);
      return;
    }
    this.counters.bindingRequests += 1;

    let response;
    try {
      response = encodeBindingResponse(
        classified.transactionId,
        rinfo.address,
        rinfo.port,
      );
    } catch {
      this.recordDrop("malformed");
      return;
    }

    if (
      response.length > this.config.amplification.maxResponseBytes ||
      response.length > classified.requestBytes * this.config.amplification.maxRatio
    ) {
      this.recordDrop("amplification");
      return;
    }

    this.counters.responsesSent += 1;
    this.counters.bytesSent += response.length;
    const recordSendError = () => {
      this.counters.responsesSent -= 1;
      this.counters.bytesSent -= response.length;
      this.counters.sendErrors += 1;
    };
    try {
      socket.send(response, rinfo.port, rinfo.address, (error) => {
        if (error) recordSendError();
      });
    } catch {
      recordSendError();
    }
  }

  handleHealthRequest(request, response) {
    if (typeof request.url !== "string" || request.url.length > 128) {
      sendJson(response, 400, { error: "bad_request" });
      return;
    }
    if (request.method !== "GET") {
      sendJson(
        response,
        405,
        { error: "method_not_allowed" },
        { Allow: "GET" },
      );
      return;
    }

    const pathname = request.url.split("?", 1)[0];
    if (pathname === "/healthz") {
      if (this.stopping || this.fatalError) {
        sendJson(response, 503, { status: "stopping" });
      } else {
        sendJson(response, 200, { status: "ok" });
      }
      return;
    }
    if (pathname === "/readyz") {
      if (this.isReady()) {
        sendJson(response, 200, {
          ready: true,
          udpListeners: this.udpSockets.length,
        });
      } else {
        sendJson(response, 503, {
          ready: false,
          code: this.fatalError ?? (this.stopping ? "stopping" : "starting"),
        });
      }
      return;
    }
    if (pathname === "/metrics") {
      const body = Buffer.from(this.renderPrometheus(), "utf8");
      response.writeHead(200, {
        "Cache-Control": "no-store",
        Connection: "close",
        "Content-Length": body.length,
        "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      });
      response.end(body);
      return;
    }
    sendJson(response, 404, { error: "not_found" });
  }

  renderPrometheus() {
    const familyCounts = { ipv4: 0, ipv6: 0 };
    for (const listener of this.config.listeners) familyCounts[listener.family] += 1;
    const lines = [
      "# HELP sovrel_stun_up Whether the STUN process is serving its local control endpoint.",
      "# TYPE sovrel_stun_up gauge",
      "sovrel_stun_up 1",
      "# HELP sovrel_stun_ready Whether all configured UDP listeners are bound.",
      "# TYPE sovrel_stun_ready gauge",
      `sovrel_stun_ready ${this.isReady() ? 1 : 0}`,
      "# HELP sovrel_stun_udp_listeners Configured UDP listeners by address family.",
      "# TYPE sovrel_stun_udp_listeners gauge",
      `sovrel_stun_udp_listeners{family="ipv4"} ${familyCounts.ipv4}`,
      `sovrel_stun_udp_listeners{family="ipv6"} ${familyCounts.ipv6}`,
      "# HELP sovrel_stun_datagrams_received_total UDP datagrams received.",
      "# TYPE sovrel_stun_datagrams_received_total counter",
      `sovrel_stun_datagrams_received_total ${this.counters.datagramsReceived}`,
      "# HELP sovrel_stun_bytes_received_total UDP payload bytes received.",
      "# TYPE sovrel_stun_bytes_received_total counter",
      `sovrel_stun_bytes_received_total ${this.counters.bytesReceived}`,
      "# HELP sovrel_stun_binding_requests_total Valid STUN Binding requests.",
      "# TYPE sovrel_stun_binding_requests_total counter",
      `sovrel_stun_binding_requests_total ${this.counters.bindingRequests}`,
      "# HELP sovrel_stun_responses_sent_total STUN Binding responses sent.",
      "# TYPE sovrel_stun_responses_sent_total counter",
      `sovrel_stun_responses_sent_total ${this.counters.responsesSent}`,
      "# HELP sovrel_stun_bytes_sent_total STUN response bytes sent.",
      "# TYPE sovrel_stun_bytes_sent_total counter",
      `sovrel_stun_bytes_sent_total ${this.counters.bytesSent}`,
      "# HELP sovrel_stun_dropped_total Datagrams dropped by fixed reason.",
      "# TYPE sovrel_stun_dropped_total counter",
    ];
    for (const reason of DROP_REASONS) {
      lines.push(`sovrel_stun_dropped_total{reason="${reason}"} ${this.counters.dropped[reason]}`);
    }
    lines.push(
      "# HELP sovrel_stun_rate_limited_total Datagrams rejected by rate-limit scope.",
      "# TYPE sovrel_stun_rate_limited_total counter",
    );
    for (const scope of RATE_LIMIT_SCOPES) {
      lines.push(
        `sovrel_stun_rate_limited_total{scope="${scope}"} ${this.counters.rateLimited[scope]}`,
      );
    }
    lines.push(
      "# HELP sovrel_stun_tracked_source_buckets Bounded in-memory source rate buckets.",
      "# TYPE sovrel_stun_tracked_source_buckets gauge",
      `sovrel_stun_tracked_source_buckets ${this.limiter.trackedSourceCount()}`,
      "# HELP sovrel_stun_send_errors_total UDP response send errors.",
      "# TYPE sovrel_stun_send_errors_total counter",
      `sovrel_stun_send_errors_total ${this.counters.sendErrors}`,
      "# HELP sovrel_stun_socket_errors_total Socket errors after startup.",
      "# TYPE sovrel_stun_socket_errors_total counter",
      `sovrel_stun_socket_errors_total ${this.counters.socketErrors}`,
    );
    return `${lines.join("\n")}\n`;
  }

  stats() {
    return {
      ready: this.isReady(),
      udpListeners: this.udpSockets.length,
      datagramsReceived: this.counters.datagramsReceived,
      bytesReceived: this.counters.bytesReceived,
      bindingRequests: this.counters.bindingRequests,
      responsesSent: this.counters.responsesSent,
      bytesSent: this.counters.bytesSent,
      sendErrors: this.counters.sendErrors,
      socketErrors: this.counters.socketErrors,
      dropped: { ...this.counters.dropped },
      rateLimited: { ...this.counters.rateLimited },
      trackedSourceBuckets: this.limiter.trackedSourceCount(),
    };
  }

  async stop() {
    if (this.stopping && !this.healthServer && this.udpSockets.length === 0) return;
    this.stopping = true;
    if (this.limiterCleanupTimer) {
      clearInterval(this.limiterCleanupTimer);
      this.limiterCleanupTimer = null;
    }

    const healthServer = this.healthServer;
    this.healthServer = null;
    const udpSockets = this.udpSockets;
    this.udpSockets = [];

    const healthClosed = new Promise((resolve) => {
      if (!healthServer || !healthServer.listening) {
        resolve();
        return;
      }
      healthServer.close(() => resolve());
      healthServer.closeAllConnections?.();
    });
    const udpClosed = udpSockets.map(
      (socket) =>
        new Promise((resolve) => {
          try {
            socket.close(() => resolve());
          } catch {
            resolve();
          }
        }),
    );
    await Promise.all([healthClosed, ...udpClosed]);
  }
}
