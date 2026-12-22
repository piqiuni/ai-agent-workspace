import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import {
  createServer as createHttpsServer,
  type Server as HttpsServer,
} from "node:https";
import type { AddressInfo } from "node:net";
import type { RelayTlsOptions } from "../server.js";
import {
  bearerToken,
  decodePathSegment,
  isLoopbackHost,
  readJsonObjectBody,
  rejectUnexpectedJsonBody,
  sendJsonResponse,
  sendTextResponse,
} from "./controlHttpIo.js";
import { TokenBucketRateLimiter } from "./rateLimiter.js";
import type {
  CreateAccountInput,
  RegisterDeviceInput,
  RegisterPushCredentialInput,
  RegisterRouteInput,
} from "./types.js";
import { MAX_CONTROL_BODY_BYTES } from "./types.js";
import {
  assertExactKeys,
  hashOpsAdminToken,
  isSha256Hex,
  requireSafeInteger,
  timingSafeHexEqual,
  PublicRelayError,
} from "./validation.js";
import type { PublicRelayControlPlane } from "./controlPlane.js";

export interface ControlHttpLogger {
  warn(event: string, fields?: Readonly<Record<string, string | number | boolean>>): void;
}
export interface ControlHttpServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly tls?: RelayTlsOptions;
  readonly allowInsecureLoopback?: boolean;
  readonly controlPlane: PublicRelayControlPlane;
  readonly opsAdminTokenSha256: string;
  readonly maxBodyBytes?: number;
  readonly maxInflightRequests?: number;
  readonly rateWindowMs?: number;
  readonly controlRequestsPerIp?: number;
  readonly maxRateLimiterKeys?: number;
  readonly ready?: () => boolean | Promise<boolean>;
  readonly metrics?: () => {
    readonly json: unknown;
    readonly prometheus: string;
  };
  readonly logger?: ControlHttpLogger;
  readonly now?: () => number;
}

export interface ControlListenInfo {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly url: string;
}

export interface ControlHttpStats {
  readonly totalRequests: number;
  readonly inflightRequests: number;
  readonly unauthorizedResponses: number;
  readonly rateLimitedResponses: number;
  readonly payloadTooLargeResponses: number;
  readonly capacityRejectedResponses: number;
  readonly errorResponses: number;
}

export class ControlHttpConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ControlHttpConfigurationError";
  }
}

function opsActionLabel(method: string, path: string): string {
  if (path === "/metrics" || path === "/ops/v1/metrics") return "metrics";
  if (path === "/ops/v1/accounts") return method === "GET" ? "accounts_list" : "account_create";
  if (path === "/ops/v1/audit") return "audit_query";
  if (path === "/ops/v1/retention/run") return "retention_run";
  if (/^\/ops\/v1\/accounts\/[^/]+\/token\/rotate$/.test(path)) return "account_token_rotate";
  if (/^\/ops\/v1\/accounts\/[^/]+\/suspend$/.test(path)) return "account_suspend";
  if (/^\/ops\/v1\/accounts\/[^/]+\/resume$/.test(path)) return "account_resume";
  if (/^\/ops\/v1\/accounts\/[^/]+\/revoke$/.test(path)) return "account_revoke";
  return "unknown";
}

function metricsPath(path: string): boolean {
  return path === "/metrics" || path === "/ops/v1/metrics";
}

function auditLimit(parsed: URL): number {
  const entries = [...parsed.searchParams.entries()];
  if (entries.length > 1 || (entries.length === 1 && entries[0]![0] !== "limit")) {
    throw new PublicRelayError("invalid_request", "audit query accepts only limit");
  }
  if (entries.length === 0) return 100;
  if (!/^\d{1,3}$/.test(entries[0]![1])) {
    throw new PublicRelayError("invalid_request", "limit must be an integer from 1 to 200");
  }
  return requireSafeInteger(Number(entries[0]![1]), "limit", 1, 200);
}

function accountPageQuery(parsed: URL): { readonly limit: number; readonly cursor?: string } {
  let limit = 200;
  let cursor: string | undefined;
  let seenLimit = false;
  let seenCursor = false;
  for (const [key, value] of parsed.searchParams.entries()) {
    if (key === "limit" && !seenLimit) {
      if (!/^\d{1,3}$/.test(value)) {
        throw new PublicRelayError("invalid_request", "limit must be an integer from 1 to 200");
      }
      limit = requireSafeInteger(Number(value), "limit", 1, 200);
      seenLimit = true;
      continue;
    }
    if (key === "cursor" && !seenCursor) {
      cursor = value;
      seenCursor = true;
      continue;
    }
    throw new PublicRelayError("invalid_request", "accounts query accepts only limit and cursor");
  }
  return cursor === undefined ? { limit } : { limit, cursor };
}

export class ControlHttpServer {
  readonly #host: string;
  readonly #port: number;
  readonly #tls: RelayTlsOptions | undefined;
  readonly #controlPlane: PublicRelayControlPlane;
  readonly #opsAdminTokenSha256: string;
  readonly #maxBodyBytes: number;
  readonly #maxInflightRequests: number;
  readonly #readyCheck: (() => boolean | Promise<boolean>) | undefined;
  readonly #metrics: ControlHttpServerOptions["metrics"];
  readonly #logger: ControlHttpLogger | undefined;
  readonly #now: () => number;
  readonly #ipLimiter: TokenBucketRateLimiter;
  readonly #accountLimiters = new Map<string, TokenBucketRateLimiter>();
  readonly #server: HttpServer | HttpsServer;
  #started = false;
  #totalRequests = 0;
  #inflightRequests = 0;
  #unauthorizedResponses = 0;
  #rateLimitedResponses = 0;
  #payloadTooLargeResponses = 0;
  #capacityRejectedResponses = 0;
  #errorResponses = 0;

  constructor(options: ControlHttpServerOptions) {
    this.#host = options.host ?? "127.0.0.1";
    this.#port = options.port ?? 8788;
    this.#tls = options.tls;
    this.#controlPlane = options.controlPlane;
    if (!isSha256Hex(options.opsAdminTokenSha256)) {
      throw new ControlHttpConfigurationError("opsAdminTokenSha256 must be a SHA-256 digest");
    }
    this.#opsAdminTokenSha256 = options.opsAdminTokenSha256;
    this.#maxBodyBytes = options.maxBodyBytes ?? MAX_CONTROL_BODY_BYTES;
    this.#maxInflightRequests =
      options.maxInflightRequests ??
      options.controlPlane.policy.maxInflightControlRequests;
    const rateWindowMs = options.rateWindowMs ?? options.controlPlane.policy.rateWindowMs;
    const requestsPerIp =
      options.controlRequestsPerIp ?? options.controlPlane.policy.controlRequestsPerIp;
    const maxKeys = options.maxRateLimiterKeys ?? options.controlPlane.policy.maxRateLimiterKeys;
    if (!Number.isSafeInteger(this.#port) || this.#port < 0 || this.#port > 65_535) {
      throw new ControlHttpConfigurationError("port must be an integer from 0 to 65535");
    }
    if (!this.#tls && (!options.allowInsecureLoopback || !isLoopbackHost(this.#host))) {
      throw new ControlHttpConfigurationError(
        "Control HTTP requires TLS on non-loopback hosts; insecure HTTP is loopback-only",
      );
    }
    if (
      !Number.isSafeInteger(this.#maxBodyBytes) ||
      this.#maxBodyBytes < 1 ||
      this.#maxBodyBytes > 1024 * 1024
    ) {
      throw new ControlHttpConfigurationError("maxBodyBytes must be from 1 to 1048576");
    }
    if (!Number.isSafeInteger(this.#maxInflightRequests) || this.#maxInflightRequests < 1) {
      throw new ControlHttpConfigurationError("maxInflightRequests must be a positive integer");
    }
    this.#readyCheck = options.ready;
    this.#metrics = options.metrics;
    this.#logger = options.logger;
    this.#now = options.now ?? Date.now;
    this.#ipLimiter = new TokenBucketRateLimiter(requestsPerIp, rateWindowMs, maxKeys);
    const handler = (request: IncomingMessage, response: ServerResponse): void => {
      void this.#handle(request, response);
    };
    this.#server = this.#tls
      ? createHttpsServer(
          { cert: this.#tls.cert, key: this.#tls.key, minVersion: "TLSv1.2" },
          handler,
        )
      : createHttpServer(handler);
    this.#server.requestTimeout = 10_000;
    this.#server.headersTimeout = 5_000;
    this.#server.keepAliveTimeout = 5_000;
  }

  async start(): Promise<ControlListenInfo> {
    if (this.#started) throw new ControlHttpConfigurationError("control server already started");
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        this.#server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        this.#server.off("error", onError);
        resolve();
      };
      this.#server.once("error", onError);
      this.#server.once("listening", onListening);
      this.#server.listen(this.#port, this.#host);
    });
    this.#started = true;
    const address = this.#server.address();
    if (!address || typeof address === "string") {
      throw new ControlHttpConfigurationError("control server did not expose a TCP address");
    }
    const concrete = address as AddressInfo;
    const secure = Boolean(this.#tls);
    return Object.freeze({
      host: concrete.address,
      port: concrete.port,
      secure,
      url: `${secure ? "https" : "http"}://${this.#formatHost(concrete.address)}:${concrete.port}`,
    });
  }

  async close(): Promise<void> {
    if (!this.#started) return;
    this.#started = false;
    await new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
      this.#server.closeAllConnections?.();
    });
  }

  stats(): ControlHttpStats {
    return Object.freeze({
      totalRequests: this.#totalRequests,
      inflightRequests: this.#inflightRequests,
      unauthorizedResponses: this.#unauthorizedResponses,
      rateLimitedResponses: this.#rateLimitedResponses,
      payloadTooLargeResponses: this.#payloadTooLargeResponses,
      capacityRejectedResponses: this.#capacityRejectedResponses,
      errorResponses: this.#errorResponses,
    });
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    this.#totalRequests += 1;
    if (this.#inflightRequests >= this.#maxInflightRequests) {
      this.#capacityRejectedResponses += 1;
      this.#sendJson(request, response, 503, {
        ok: false,
        error: { code: "service_unavailable", message: "control plane is at request capacity" },
      }, { "Retry-After": "1", Connection: "close" });
      return;
    }
    this.#inflightRequests += 1;
    try {
      await this.#dispatch(request, response);
    } catch (error) {
      this.#handleError(request, response, error);
    } finally {
      this.#inflightRequests -= 1;
    }
  }

  async #dispatch(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = request.method ?? "";
    let parsed: URL;
    try {
      parsed = new URL(request.url ?? "/", "http://control.invalid");
    } catch {
      throw new PublicRelayError("invalid_request", "request URL is invalid");
    }
    const path = parsed.pathname;
    if (method === "GET" && path === "/healthz") {
      if (parsed.search) {
        throw new PublicRelayError("invalid_request", "query parameters are not accepted");
      }
      this.#sendJson(request, response, this.#started ? 200 : 503, {
        status: this.#started ? "ok" : "stopping",
      });
      return;
    }
    if (method === "GET" && path === "/readyz") {
      if (parsed.search) {
        throw new PublicRelayError("invalid_request", "query parameters are not accepted");
      }
      let ready = this.#started;
      if (ready && this.#readyCheck) {
        try {
          ready = await this.#readyCheck();
        } catch {
          ready = false;
        }
      }
      this.#sendJson(request, response, ready ? 200 : 503, { ready });
      return;
    }

    const ipDecision = this.#ipLimiter.consume(
      this.#controlPlane.controlClientRef(request.socket.remoteAddress ?? null),
      this.#now(),
    );
    if (!ipDecision.allowed) {
      this.#rateLimitedResponses += 1;
      throw new PublicRelayError("rate_limited", "control request rate limit exceeded", {
        retryAfterMs: ipDecision.retryAfterMs,
      });
    }
    const queryAllowed =
      method === "GET" &&
      (path === "/control/v1/audit" || path === "/ops/v1/audit" || path === "/ops/v1/accounts");
    if (parsed.search && !queryAllowed) {
      throw new PublicRelayError("invalid_request", "query parameters are not accepted");
    }
    if (path.startsWith("/ops/v1/") || path === "/metrics") {
      const action = opsActionLabel(method, path);
      try {
        this.#requireOpsAuth(request);
      } catch (error) {
        this.#controlPlane.recordOpsAccess("denied", `${action}_unauthorized`);
        throw error;
      }
      if (!metricsPath(path)) {
        this.#controlPlane.recordOpsAccess("allowed", `${action}_authenticated`);
      }
      await this.#dispatchOps(request, response, method, path, parsed);
      return;
    }
    if (path.startsWith("/control/v1/")) {
      const account = this.#requireAccountAuth(request);
      this.#consumeAccountRequestBudget(account.accountId);
      await this.#dispatchAccount(request, response, method, path, parsed, account.accountId);
      return;
    }
    throw new PublicRelayError("not_found", "endpoint was not found");
  }

  async #dispatchOps(
    request: IncomingMessage,
    response: ServerResponse,
    method: string,
    path: string,
    parsed: URL,
  ): Promise<void> {
    if (path === "/metrics") {
      this.#requireMethod(method, "GET");
      this.#sendText(
        request,
        response,
        200,
        this.#metrics?.().prometheus ?? "sovrel_relay_control_up 1\n",
        "text/plain; version=0.0.4; charset=utf-8",
      );
      return;
    }
    if (path === "/ops/v1/metrics") {
      this.#requireMethod(method, "GET");
      const payload = this.#metrics?.().json ?? {
        controlPlane: this.#controlPlane.metrics(),
        http: this.stats(),
      };
      this.#sendJson(request, response, 200, { ok: true, result: payload });
      return;
    }
    if (path === "/ops/v1/accounts") {
      if (method === "GET") {
        const query = accountPageQuery(parsed);
        this.#sendJson(request, response, 200, {
          ok: true,
          result: this.#controlPlane.listAccounts(query.limit, query.cursor),
        });
      } else {
        this.#requireMethod(method, "POST");
        const body = await this.#readBodyObject(request, true);
        const result = this.#controlPlane.createAccount(body as unknown as CreateAccountInput);
        this.#sendJson(request, response, 201, { ok: true, result });
      }
      return;
    }
    if (path === "/ops/v1/audit") {
      this.#requireMethod(method, "GET");
      this.#sendJson(request, response, 200, {
        ok: true,
        result: this.#controlPlane.queryOpsAudit(auditLimit(parsed)),
      });
      return;
    }
    if (path === "/ops/v1/retention/run") {
      this.#requireMethod(method, "POST");
      await this.#rejectUnexpectedBody(request);
      this.#sendJson(request, response, 200, {
        ok: true,
        result: this.#controlPlane.runRetention(),
      });
      return;
    }
    const accountAction = /^\/ops\/v1\/accounts\/([^/]+)\/(token\/rotate|suspend|resume|revoke)$/.exec(
      path,
    );
    if (accountAction) {
      this.#requireMethod(method, "POST");
      await this.#rejectUnexpectedBody(request);
      const accountId = decodePathSegment(accountAction[1]!);
      const action = accountAction[2]!;
      if (action === "token/rotate") {
        const result = this.#controlPlane.rotateAccountAdminToken(accountId);
        this.#sendJson(request, response, 200, { ok: true, result });
      } else if (action === "suspend") {
        this.#sendJson(request, response, 200, {
          ok: true,
          result: this.#controlPlane.suspendAccount(accountId),
        });
      } else if (action === "resume") {
        this.#sendJson(request, response, 200, {
          ok: true,
          result: this.#controlPlane.resumeAccount(accountId),
        });
      } else {
        this.#sendJson(request, response, 200, {
          ok: true,
          result: this.#controlPlane.revokeAccount(accountId),
        });
      }
      return;
    }
    throw new PublicRelayError("not_found", "endpoint was not found");
  }

  async #dispatchAccount(
    request: IncomingMessage,
    response: ServerResponse,
    method: string,
    path: string,
    parsed: URL,
    accountId: string,
  ): Promise<void> {
    if (path === "/control/v1/account") {
      this.#requireMethod(method, "GET");
      this.#sendJson(request, response, 200, {
        ok: true,
        result: this.#controlPlane.getAccount(accountId),
      });
      return;
    }
    if (path === "/control/v1/devices") {
      if (method === "GET") {
        this.#sendJson(request, response, 200, {
          ok: true,
          result: this.#controlPlane.listDevices(accountId),
        });
        return;
      }
      this.#requireMethod(method, "POST");
      const body = await this.#readBodyObject(request, true);
      this.#sendJson(request, response, 201, {
        ok: true,
        result: this.#controlPlane.registerDevice(
          accountId,
          body as unknown as RegisterDeviceInput,
        ),
      });
      return;
    }
    const deviceAction =
      /^\/control\/v1\/devices\/([^/]+)\/(revoke|key-epoch)$/.exec(path);
    if (deviceAction) {
      this.#requireMethod(method, "POST");
      const deviceId = decodePathSegment(deviceAction[1]!);
      if (deviceAction[2] === "revoke") {
        await this.#rejectUnexpectedBody(request);
        this.#sendJson(request, response, 200, {
          ok: true,
          result: this.#controlPlane.revokeDevice(accountId, deviceId),
        });
      } else {
        const body = await this.#readBodyObject(request, true);
        assertExactKeys(body, ["keyEpoch"], [], "keyEpochRequest");
        this.#sendJson(request, response, 200, {
          ok: true,
          result: this.#controlPlane.rotateDeviceKeyEpoch(
            accountId,
            deviceId,
            body.keyEpoch as number,
          ),
        });
      }
      return;
    }
    if (path === "/control/v1/routes") {
      if (method === "GET") {
        this.#sendJson(request, response, 200, {
          ok: true,
          result: this.#controlPlane.listRoutes(accountId),
        });
        return;
      }
      this.#requireMethod(method, "POST");
      const body = await this.#readBodyObject(request, true);
      this.#sendJson(request, response, 201, {
        ok: true,
        result: this.#controlPlane.registerRoute(
          accountId,
          body as unknown as RegisterRouteInput,
        ),
      });
      return;
    }
    const routeAction =
      /^\/control\/v1\/routes\/([^/]+)\/(revoke|credentials|credentials\/rotate)$/.exec(path);
    if (routeAction) {
      const routeId = decodePathSegment(routeAction[1]!);
      const action = routeAction[2]!;
      if (action === "revoke") {
        this.#requireMethod(method, "POST");
        await this.#rejectUnexpectedBody(request);
        this.#sendJson(request, response, 200, {
          ok: true,
          result: this.#controlPlane.revokeRoute(accountId, routeId),
        });
        return;
      }
      if (action === "credentials" && method === "GET") {
        this.#sendJson(request, response, 200, {
          ok: true,
          result: this.#controlPlane.listJoinCredentials(accountId, routeId),
        });
        return;
      }
      this.#requireMethod(method, "POST");
      const body = await this.#readBodyObject(request, true);
      assertExactKeys(body, ["role"], ["ttlMs"], "credentialRequest");
      const options =
        body.ttlMs === undefined ? undefined : { ttlMs: body.ttlMs as number };
      const result =
        action === "credentials"
          ? this.#controlPlane.issueJoinCredential(
              accountId,
              routeId,
              body.role as never,
              options,
            )
          : this.#controlPlane.rotateJoinCredential(
              accountId,
              routeId,
              body.role as never,
              options,
            );
      this.#sendJson(request, response, 201, { ok: true, result });
      return;
    }
    const credentialDelete = /^\/control\/v1\/credentials\/([^/]+)$/.exec(path);
    if (credentialDelete) {
      this.#requireMethod(method, "DELETE");
      await this.#rejectUnexpectedBody(request);
      this.#sendJson(request, response, 200, {
        ok: true,
        result: this.#controlPlane.revokeCredential(
          accountId,
          decodePathSegment(credentialDelete[1]!),
        ),
      });
      return;
    }
    if (path === "/control/v1/push-credentials") {
      if (method === "GET") {
        this.#sendJson(request, response, 200, {
          ok: true,
          result: this.#controlPlane.listPushCredentials(accountId),
        });
        return;
      }
      this.#requireMethod(method, "POST");
      const body = await this.#readBodyObject(request, true);
      this.#sendJson(request, response, 201, {
        ok: true,
        result: this.#controlPlane.registerPushCredential(
          accountId,
          body as unknown as RegisterPushCredentialInput,
        ),
      });
      return;
    }
    const pushDelete = /^\/control\/v1\/push-credentials\/([^/]+)\/(ios|android)$/.exec(path);
    if (pushDelete) {
      this.#requireMethod(method, "DELETE");
      await this.#rejectUnexpectedBody(request);
      this.#sendJson(request, response, 200, {
        ok: true,
        result: this.#controlPlane.revokePushCredential(
          accountId,
          decodePathSegment(pushDelete[1]!),
          pushDelete[2]!,
        ),
      });
      return;
    }
    if (path === "/control/v1/audit") {
      this.#requireMethod(method, "GET");
      this.#sendJson(request, response, 200, {
        ok: true,
        result: this.#controlPlane.queryAudit(accountId, auditLimit(parsed)),
      });
      return;
    }
    throw new PublicRelayError("not_found", "endpoint was not found");
  }

  #requireOpsAuth(request: IncomingMessage): void {
    const token = bearerToken(request);
    if (!token) {
      this.#unauthorizedResponses += 1;
      throw new PublicRelayError("unauthorized", "bearer token is required");
    }
    const actual = hashOpsAdminToken(token);
    if (!timingSafeHexEqual(this.#opsAdminTokenSha256, actual)) {
      this.#unauthorizedResponses += 1;
      throw new PublicRelayError("unauthorized", "bearer token is invalid");
    }
  }

  #requireAccountAuth(request: IncomingMessage): {
    readonly accountId: string;
    readonly maxControlRequestsPerWindow: number;
  } {
    const token = bearerToken(request);
    if (!token) {
      this.#unauthorizedResponses += 1;
      throw new PublicRelayError("unauthorized", "bearer token is required");
    }
    const account = this.#controlPlane.authenticateAccountToken(token);
    if (!account) {
      this.#unauthorizedResponses += 1;
      throw new PublicRelayError("unauthorized", "bearer token is invalid");
    }
    if (account.status !== "active") {
      throw new PublicRelayError("account_inactive", "account is not active");
    }
    return {
      accountId: account.accountId,
      maxControlRequestsPerWindow: account.quotas.maxControlRequestsPerWindow,
    };
  }

  #consumeAccountRequestBudget(accountId: string): void {
    let limiter = this.#accountLimiters.get(accountId);
    if (!limiter) {
      const account = this.#controlPlane.getAccount(accountId);
      limiter = new TokenBucketRateLimiter(
        account.quotas.maxControlRequestsPerWindow,
        this.#controlPlane.policy.rateWindowMs,
        1,
      );
      this.#accountLimiters.set(accountId, limiter);
    }
    const decision = limiter.consume(accountId, this.#now());
    if (!decision.allowed) {
      this.#rateLimitedResponses += 1;
      throw new PublicRelayError("rate_limited", "account control rate limit exceeded", {
        retryAfterMs: decision.retryAfterMs,
      });
    }
  }

  #requireMethod(actual: string, expected: string): void {
    if (actual !== expected) {
      throw new PublicRelayError("method_not_allowed", `method must be ${expected}`, {
        httpStatus: 405,
      });
    }
  }

  async #rejectUnexpectedBody(request: IncomingMessage): Promise<void> {
    await rejectUnexpectedJsonBody(request);
  }

  async #readBodyObject(
    request: IncomingMessage,
    required: boolean,
  ): Promise<Record<string, unknown>> {
    return readJsonObjectBody(request, this.#maxBodyBytes, required);
  }

  #handleError(request: IncomingMessage, response: ServerResponse, error: unknown): void {
    if (response.headersSent || response.writableEnded) return;
    const publicError =
      error instanceof PublicRelayError
        ? error
        : new PublicRelayError("internal_error", "control request failed");
    if (publicError.code === "payload_too_large") this.#payloadTooLargeResponses += 1;
    if (publicError.code === "internal_error") this.#errorResponses += 1;
    if (!(error instanceof PublicRelayError)) {
      this.#logger?.warn("control_request_failed", { code: "internal_error" });
    }
    const headers: Record<string, string> = {};
    if (publicError.retryAfterMs !== null) {
      headers["Retry-After"] = String(Math.max(1, Math.ceil(publicError.retryAfterMs / 1000)));
    }
    if (publicError.code === "payload_too_large") headers.Connection = "close";
    this.#sendJson(
      request,
      response,
      publicError.httpStatus,
      { ok: false, error: { code: publicError.code, message: publicError.message } },
      headers,
    );
  }

  #sendJson(
    request: IncomingMessage,
    response: ServerResponse,
    status: number,
    payload: unknown,
    headers: Readonly<Record<string, string>> = {},
  ): void {
    sendJsonResponse(request, response, status, payload, headers);
  }

  #sendText(
    _request: IncomingMessage,
    response: ServerResponse,
    status: number,
    body: string,
    contentType: string,
  ): void {
    sendTextResponse(response, status, body, contentType);
  }

  #formatHost(address: string): string {
    return address.includes(":") ? `[${address}]` : address;
  }
}
