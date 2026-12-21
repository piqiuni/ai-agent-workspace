import crypto from "node:crypto";
import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  deletePathMappingsForHost,
  deleteMediaRefsForHost,
  deleteHost,
  ensureDefaultLocalHost,
  getAgent,
  getHost,
  insertHost,
  listHostEvents,
  listHosts,
  updateHost,
  type HostConfig,
} from "../db.js";
import { connectionFor, dropConnection } from "../hub.js";
import { agentHostState, agentVersionFor } from "../agents.js";
import { clearHostTelemetry, peekHostTelemetry, sampleHostTelemetry } from "../telemetry.js";
import {
  clearProviderProbes,
  latestProviderProbe,
  probeProvider,
} from "../provider-probe.js";
import { probeHostWithoutCodex } from "../hostProviderProbe.js";
import { projectHostConnectivity } from "../hostReachability.js";
import { classifyProbeFailure, redactAbsolutePaths } from "../probe.js";
import {
  PROVIDER_IDS,
  type HostRecommendationStatus,
  type ProviderId,
} from "../contracts.js";
import { hostPathSemanticsFrom } from "../hostPath.js";
import { rankHostRecommendations } from "../hostRecommendation.js";
import { inventoryHostConfig } from "../hostConfigInventory.js";
import {
  PROVIDER_AUTH_MAX_REFRESH_TARGETS,
  providerAuthMatrix,
  refreshProviderAuth,
  type ProviderAuthRefreshTarget,
} from "../providerAuthMatrix.js";
import { CODEX_PROTOCOL_DESCRIPTOR, type ObservedCodexEvent } from "../codexProtocolObserver.js";
import { MAX_OBSERVED_REPLAY_EVENTS, runRemoteAsync } from "../rpc/host-connection.js";
import { enabledHostProviders } from "../hostProviderEnablement.js";

export const hostsRouter = express.Router();

const MAX_HOST_PATH_LENGTH = 1024;

/**
 * Optional SSH path input. `null`, `undefined` and blank strings all mean "not
 * configured", which lets PATCH explicitly clear a stored value. Invalid input
 * fails closed with a fixed message so the raw path never reaches the client.
 */
function optionalSshPath(value: unknown): string | null | false {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (text.length > MAX_HOST_PATH_LENGTH || /[\u0000-\u001f]/.test(text)) return false;
  return text;
}

/** Optional provider executable. Blank/null clears; control characters fail closed. */
function optionalProviderBinary(value: unknown): string | null | false {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (text.length > MAX_HOST_PATH_LENGTH || /[\u0000-\u001f]/.test(text)) return false;
  return text;
}

/** `null`, blank and `0` clear the port; only 1-65535 integers are stored. */
function optionalSshPort(value: unknown): number | null | false {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const port = typeof value === "number" ? value : Number(String(value).trim());
  if (port === 0) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  return port;
}

function normalizeInput(
  body: Record<string, unknown>,
  preservedSemantics?: Pick<HostConfig, "platform" | "caseSensitivity" | "homePath">,
): HostConfig | string {
  const name = String(body.name ?? "").trim().slice(0, 80);
  if (!name) return "name is required";
  const kind = String(body.kind ?? "");
  if (!["local", "ssh", "ws", "agent"].includes(kind)) return "kind must be local, ssh or ws";

  const config: HostConfig = {
    name,
    kind: kind as HostConfig["kind"],
  };
  if (preservedSemantics) {
    Object.assign(config, preservedSemantics);
  }
  if (kind === "ssh") {
    const target = String(body.sshTarget ?? "").trim();
    if (!/^[A-Za-z0-9_.@:/[\]-]{1,200}$/.test(target)) return "sshTarget is invalid";
    config.sshTarget = target;
    if (Object.prototype.hasOwnProperty.call(body, "sshPort")) {
      const port = optionalSshPort(body.sshPort);
      if (port === false) return "sshPort must be an integer between 1 and 65535";
      if (port === null) delete config.sshPort;
      else config.sshPort = port;
    }
    if (Object.prototype.hasOwnProperty.call(body, "sshKeyPath")) {
      const keyPath = optionalSshPath(body.sshKeyPath);
      if (keyPath === false) return "sshKeyPath is invalid";
      if (keyPath === null) delete config.sshKeyPath;
      else config.sshKeyPath = keyPath;
    }
    if (Object.prototype.hasOwnProperty.call(body, "sshKnownHostsPath")) {
      const knownHostsPath = optionalSshPath(body.sshKnownHostsPath);
      if (knownHostsPath === false) return "sshKnownHostsPath is invalid";
      if (knownHostsPath === null) delete config.sshKnownHostsPath;
      else config.sshKnownHostsPath = knownHostsPath;
    }
    if (Object.prototype.hasOwnProperty.call(body, "codexSshTransport")) {
      const transport = body.codexSshTransport;
      if (transport === null || transport === undefined || transport === "") {
        delete config.codexSshTransport;
      } else if (transport !== "proxy" && transport !== "managed-websocket") {
        return "codexSshTransport must be proxy or managed-websocket";
      } else {
        config.codexSshTransport = transport;
      }
    }
  }
  if (kind === "ws") {
    const url = String(body.wsUrl ?? "").trim();
    if (!/^wss?:\/\/[A-Za-z0-9_.:/-]+$/.test(url)) return "wsUrl must be a ws:// or wss:// URL";
    config.wsUrl = url;
  }
  if (Object.prototype.hasOwnProperty.call(body, "providers")) {
    if (!Array.isArray(body.providers) || body.providers.length > PROVIDER_IDS.length) {
      return `providers must be an array of at most ${PROVIDER_IDS.length} provider IDs`;
    }
    const providers: string[] = [];
    for (const value of body.providers) {
      if (typeof value !== "string" || !PROVIDER_IDS.includes(value as ProviderId)) {
        return "providers contains an unsupported provider ID";
      }
      if (providers.includes(value)) return "providers contains a duplicate provider ID";
      providers.push(value);
    }
    config.providers = providers;
  }
  if (body.codexHome) config.codexHome = String(body.codexHome).trim();
  if (body.codexBin) config.codexBin = String(body.codexBin).trim();
  if (Object.prototype.hasOwnProperty.call(body, "claudeBin")) {
    const claudeBin = optionalProviderBinary(body.claudeBin);
    if (claudeBin === false) return "claudeBin is invalid";
    if (claudeBin === null) delete config.claudeBin;
    else config.claudeBin = claudeBin;
  }
  if (Object.prototype.hasOwnProperty.call(body, "agyBin")) {
    const agyBin = optionalProviderBinary(body.agyBin);
    if (agyBin === false) return "agyBin is invalid";
    if (agyBin === null) delete config.agyBin;
    else config.agyBin = agyBin;
  }
  if (Object.prototype.hasOwnProperty.call(body, "claudeHome")) {
    const claudeHome = String(body.claudeHome).trim();
    if (claudeHome.length > 400 || /[\u0000-\u001f]/.test(claudeHome)) {
      return "claudeHome is invalid";
    }
    if (claudeHome) config.claudeHome = claudeHome;
    else delete config.claudeHome;
  }
  if (body.proxySocket) config.proxySocket = String(body.proxySocket).trim();
  if (body.agentId) config.agentId = String(body.agentId).trim();
  if (body.agentAlias) config.agentAlias = String(body.agentAlias).trim();
  config.enabled = body.enabled !== false;
  return config;
}

function describe(
  userId: string,
  hostId: string,
  config: HostConfig,
  configRevision: number,
): Record<string, unknown> {
  const pathSemantics = hostPathSemanticsFrom(config);
  if (config.enabled === false) {
    return {
      id: hostId,
      ...config,
      ...pathSemantics,
      configRevision,
      status: "disabled",
      hostReachable: false,
      cliStatus: "unknown",
      lastSeenAt: null,
      lastAttemptAt: null,
      lastErrorAt: null,
      errorKind: null,
      error: null,
      serverVersion: null,
    };
  }
  if (config.kind === "agent") {
    const state = agentHostState(userId, hostId);
    const status = state.state === "online" ? "online" : "offline";
    const agent = config.agentId ? getAgent(config.agentId) : null;
    const errorKind = state.error ? classifyProbeFailure(state.error, status).kind : null;
    return {
      id: hostId,
      ...config,
      ...pathSemantics,
      configRevision,
      status,
      hostReachable: status === "online",
      cliStatus: status === "online" ? "ready" : errorKind ? "error" : "unknown",
      lastSeenAt: agent?.lastSeenAt ?? null,
      lastAttemptAt: null,
      lastErrorAt: null,
      errorKind,
      error: redactAbsolutePaths(state.error),
      serverVersion: agentVersionFor(userId, hostId),
    };
  }
  const connection = connectionFor(userId, { id: hostId, userId, config, createdAt: 0, updatedAt: 0 });
  const providerProbes = enabledHostProviders(config).map((provider) =>
    latestProviderProbe(userId, hostId, provider),
  );
  const connectivity = projectHostConnectivity({
    kind: config.kind,
    enabled: config.enabled,
    providers: enabledHostProviders(config),
    connectionStatus: connection.state.status,
    errorKind: connection.state.errorKind,
    telemetry: peekHostTelemetry(userId, hostId),
    providerProbes,
  });
  return {
    id: hostId,
    ...config,
    ...pathSemantics,
    configRevision,
    status: connection.state.status,
    hostReachable: connectivity.hostReachable,
    cliStatus: connectivity.cliStatus,
    lastSeenAt: connection.state.lastSeenAt,
    lastAttemptAt: connection.state.lastAttemptAt,
    lastErrorAt: connection.state.lastErrorAt,
    errorKind: connection.state.errorKind,
    error: redactAbsolutePaths(connection.state.error),
    serverVersion: connection.state.serverVersion,
  };
}

hostsRouter.get("/", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.json({
    hosts: listHosts(user.id).map((host) =>
      describe(user.id, host.id, host.config, host.updatedAt),
    ),
  });
});

/**
 * Passive cross-Host Provider auth matrix. This route must never probe: it
 * returns only the last known CLI result already present in the Gateway's
 * provider-probe cache. Explicit Refresh goes through the narrow POST below.
 */
hostsRouter.get("/provider-auth", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.json(providerAuthMatrix(user.id, listHosts(user.id), { now: Date.now() }));
});

/**
 * Explicit bounded CLI refresh for selected Host/Provider pairs. Foreign and
 * disabled Hosts are reported as skipped; per-target failures stay isolated.
 * The request body is validated here so the module only sees typed targets.
 */
hostsRouter.post("/provider-auth/refresh", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (!Array.isArray(body.targets) || body.targets.length === 0) {
    res.status(400).json({ error: "targets are required", code: "validation_failed" });
    return;
  }
  if (body.targets.length > PROVIDER_AUTH_MAX_REFRESH_TARGETS) {
    res.status(400).json({
      error: `at most ${PROVIDER_AUTH_MAX_REFRESH_TARGETS} targets are allowed`,
      code: "validation_failed",
    });
    return;
  }

  const targets: ProviderAuthRefreshTarget[] = [];
  for (const entry of body.targets) {
    if (!entry || typeof entry !== "object") {
      res.status(400).json({ error: "target is invalid", code: "validation_failed" });
      return;
    }
    const hostId = typeof (entry as Record<string, unknown>).hostId === "string"
      ? String((entry as Record<string, unknown>).hostId).trim()
      : "";
    if (!hostId || hostId.length > 128 || /[\u0000-\u001f\u007f]/.test(hostId)) {
      res.status(400).json({ error: "target hostId is invalid", code: "validation_failed" });
      return;
    }
    const provider = (entry as Record<string, unknown>).provider;
    if (typeof provider !== "string" || !PROVIDER_IDS.includes(provider as ProviderId)) {
      res.status(400).json({ error: "target provider is invalid", code: "validation_failed" });
      return;
    }
    targets.push({ hostId, provider: provider as ProviderId });
  }

  try {
    res.json(
      await refreshProviderAuth(user.id, listHosts(user.id), targets, { now: Date.now() }),
    );
  } catch (error) {
    res.status(502).json({
      error: redactAbsolutePaths((error as Error).message) || "provider auth refresh failed",
      code: "upstream_failed",
    });
  }
});

/**
 * Explicit first-use recovery path. It is intentionally not a login/setup side
 * effect: the caller asks for the default Local Host and retries idempotently.
 */
hostsRouter.post("/local-default", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const { host, created, restored } = ensureDefaultLocalHost(user.id);
  res.json({
    host: describe(user.id, host.id, host.config, host.updatedAt),
    created,
    restored,
  });
});

/**
 * Read-only Host lifecycle history. Events are written only when a real
 * connection settles on online/offline/auth-required, so this route never
 * samples a Host, retries a connection, or promotes stale state to recovery.
 */
hostsRouter.get("/events", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const hosts = listHosts(user.id);
  const hostId = typeof req.query.hostId === "string" ? req.query.hostId : undefined;
  if (hostId && !hosts.some((host) => host.id === hostId)) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  const limitValue = Number(req.query.limit ?? 50);
  const limit = Number.isFinite(limitValue) ? Math.min(Math.max(Math.trunc(limitValue), 1), 100) : 50;
  const byId = new Map(hosts.map((host) => [host.id, host]));
  const events = listHostEvents(user.id, { hostId, limit }).map((event) => {
    const host = byId.get(event.hostId);
    return {
      id: event.id,
      hostId: event.hostId,
      hostName: host?.config.name ?? event.hostId,
      hostKind: host?.config.kind ?? "unknown",
      status: event.status,
      previousStatus: event.previousStatus,
      errorKind: event.errorKind,
      error: event.error,
      at: event.at,
    };
  });
  res.json({ events, generatedAt: Date.now() });
});

/**
 * Read-only scheduling advice. It samples enabled local/SSH/Agent Hosts through
 * the existing 15s telemetry cache and never routes work, migrates tasks, or
 * opens a provider session. Disabled, WS, stale, offline and error Hosts are
 * reported under `excluded` instead of being treated as healthy.
 */
hostsRouter.get("/recommendation", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const hosts = listHosts(user.id);
  const eligible = hosts.filter(
    (host) =>
      host.config.enabled !== false &&
      (host.config.kind === "local" ||
        host.config.kind === "ssh" ||
        host.config.kind === "agent"),
  );
  const samples = await Promise.all(
    eligible.map(async (host) => [host.id, await sampleHostTelemetry(user.id, host)] as const),
  );
  const telemetryByHostId = new Map(samples);
  const candidates = hosts.map((host) => {
    const description = describe(user.id, host.id, host.config, host.updatedAt);
    return {
      id: host.id,
      name: host.config.name,
      kind: host.config.kind,
      enabled: host.config.enabled !== false,
      status: description.status as HostRecommendationStatus,
    };
  });
  res.json(rankHostRecommendations(candidates, telemetryByHostId, Date.now()));
});

/**
 * Host-level read-only Codex observation stream. This deliberately has a
 * separate endpoint from transcript/session SSE: it emits only the frozen
 * structural observer contract and never forwards raw notification params.
 * Reconnects can replay a bounded cursor window from the current HostConnection.
 */
hostsRouter.get("/:id/codex/observer", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  if (host.config.enabled === false) {
    res.status(409).json({
      error: "host is disabled",
      code: "conflict",
      kind: "disabled",
    });
    return;
  }

  const threadId = typeof req.query.threadId === "string" ? req.query.threadId.trim() : "";
  if (threadId && (threadId.length > 256 || /[\u0000-\u001f\u007f]/.test(threadId))) {
    res.status(400).json({ error: "threadId is invalid", code: "validation_failed" });
    return;
  }

  const connection = connectionFor(user.id, host);
  try {
    await connection.ensureConnected();
  } catch (error) {
    res.status(502).json({
      error: redactAbsolutePaths((error as Error).message) || "host connection failed",
      code: "upstream_failed",
    });
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });

  let closed = false;
  const send = (event: string, data: unknown, eventId?: string): void => {
    if (closed) return;
    const idLine = eventId ? `id: ${eventId}\n` : "";
    res.write(`${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const subscription = connection.subscribeObservedWithReplay(
    req.header("Last-Event-ID"),
    (event: ObservedCodexEvent, cursor: string) => {
      if (threadId && event.threadId !== threadId) return;
      send("codex-observed", event, cursor);
    },
  );
  send("observer-descriptor", {
    hostId: host.id,
    descriptor: CODEX_PROTOCOL_DESCRIPTOR,
    replay: "bounded",
    replayCapacity: MAX_OBSERVED_REPLAY_EVENTS,
    cursorScope: "host-connection",
    replayStatus: subscription.replay.status,
  });
  if (subscription.replay.status === "reset") {
    send(
      "observer-reset",
      { reason: subscription.replay.reason },
      subscription.replay.cursor,
    );
  } else {
    for (const entry of subscription.replay.events) {
      if (threadId && entry.event.threadId !== threadId) continue;
      send("codex-observed", entry.event, entry.cursor);
    }
  }
  res.on("close", () => {
    closed = true;
    subscription.unsubscribe();
  });
});

hostsRouter.post("/", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const config = normalizeInput(req.body ?? {});
  if (typeof config === "string") {
    res.status(400).json({ error: config });
    return;
  }
  if (config.kind === "agent") {
    res.status(400).json({ error: "agent hosts are created by the local agent" });
    return;
  }
  const id = crypto.randomUUID();
  const inserted = insertHost(user.id, id, config);
  res.json({ host: describe(user.id, id, config, inserted.updatedAt) });
});

const HOST_IDENTITY_FIELDS = [
  "kind",
  "sshTarget",
  "sshPort",
  "sshKeyPath",
  "sshKnownHostsPath",
  "wsUrl",
  "proxySocket",
  "agentId",
  "agentAlias",
  "codexHome",
  "homePath",
  "platform",
  "caseSensitivity",
] as const;

/**
 * Verified path mappings are authorized against the machine/user the Host
 * points at. `codexSshTransport` is deliberately not an identity field: both
 * transports reach the same SSH target, and path reports always run through
 * `runRemoteAsync` over that target, so switching transport must not revoke
 * paths. Blank optional strings also compare equal to an absent field, because
 * older rows could store `""` where the runtime behaves as unset.
 */
function canonicalIdentityValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const text = value.trim();
  return text === "" ? undefined : text;
}

function hostIdentityChanged(before: HostConfig, after: HostConfig): boolean {
  return HOST_IDENTITY_FIELDS.some(
    (field) => canonicalIdentityValue(before[field]) !== canonicalIdentityValue(after[field]),
  );
}

hostsRouter.patch("/:id", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found" });
    return;
  }
  const merged = { ...host.config, ...(req.body ?? {}) };
  const config = normalizeInput(merged, host.config);
  if (typeof config === "string") {
    res.status(400).json({ error: config });
    return;
  }
  dropConnection(user.id, host.id);
  clearHostTelemetry(user.id, host.id);
  clearProviderProbes(user.id, host.id);
  if (hostIdentityChanged(host.config, config)) {
    deleteMediaRefsForHost(user.id, host.id);
    deletePathMappingsForHost(user.id, host.id);
    delete config.platform;
    delete config.caseSensitivity;
    delete config.homePath;
  }
  if (config.enabled === false) deletePathMappingsForHost(user.id, host.id);
  const updated = updateHost(user.id, host.id, config);
  res.json({
    host: describe(user.id, host.id, config, updated?.updatedAt ?? host.updatedAt),
  });
});

hostsRouter.delete("/:id", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  dropConnection(user.id, String(req.params.id));
  clearHostTelemetry(user.id, String(req.params.id));
  clearProviderProbes(user.id, String(req.params.id));
  deleteHost(user.id, String(req.params.id));
  res.json({ ok: true });
});

hostsRouter.get("/:id/telemetry", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found" });
    return;
  }
  if (host.config.enabled === false) {
    res.status(409).json({
      error: "host is disabled",
      code: "conflict",
      kind: "disabled",
    });
    return;
  }
  const fresh = req.query.fresh === "1" || req.query.fresh === "true";
  const rawTtl = req.query.ttlMs !== undefined ? Number(req.query.ttlMs) : undefined;
  const ttlMs = rawTtl !== undefined && Number.isFinite(rawTtl) ? rawTtl : undefined;
  try {
    res.json({
      telemetry: await sampleHostTelemetry(user.id, host, Date.now(), undefined, {
        fresh, ttlMs,
        staleWhileRevalidate: !fresh && (req.query.swr === "1" || req.query.swr === "true"),
      }),
    });
  } catch (error) {
    res.status(502).json({ error: (error as Error).message, code: "upstream_failed" });
  }
});

/**
 * Read-only configuration inventory. The default request is fully passive: it
 * classifies stored fields, reports the cached Provider probe summary, and does
 * not stat paths, open sockets, or spawn SSH. `validate=1` explicitly asks for a
 * bounded metadata-only path check; nothing is written to the Host or database.
 */
hostsRouter.get("/:id/config/inventory", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  const validate = req.query.validate === "1";
  try {
    res.json(await inventoryHostConfig(user.id, host, { validate }));
  } catch (error) {
    res.status(502).json({
      error: redactAbsolutePaths((error as Error).message) || "config inventory failed",
      code: "upstream_failed",
    });
  }
});

hostsRouter.post("/:id/probe", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found" });
    return;
  }
  if (host.config.enabled === false) {
    res.status(409).json({
      ok: false,
      disabled: true,
      detail: "host is disabled",
      latencyMs: 0,
      code: "conflict",
      kind: "disabled",
      lastErrorAt: null,
    });
    return;
  }
  const connection = connectionFor(user.id, host);
  const started = Date.now();
  try {
    const withoutCodex = await probeHostWithoutCodex(user.id, host, {
      startedAt: started,
      connectionStatus: connection.state.status,
      lastErrorAt: connection.state.lastErrorAt,
    });
    if (withoutCodex) {
      res.json(withoutCodex);
      return;
    }
  } catch (error) {
    res.status(502).json({
      error: redactAbsolutePaths((error as Error).message) || "provider probe failed",
      code: "upstream_failed",
    });
    return;
  }
  try {
    await connection.ensureConnected();
    if (latestProviderProbe(user.id, host.id, "codex")?.availability === "missing") {
      clearProviderProbes(user.id, host.id);
    }
    res.json({
      ok: true,
      sshReachable: true,
      detail: connection.state.serverVersion || "connected",
      codexVersion: connection.state.serverVersion,
      latencyMs: Date.now() - started,
      lastErrorAt: connection.state.lastErrorAt,
    });
  } catch (error) {
    // A failed probe is a successful diagnostic answer, not an API error: the
    // client needs `ok: false` plus a stable kind to render the result.
    let failure = classifyProbeFailure(error, connection.state.status);
    let sshReachable = host.config.kind === "local" || failure.kind === "cli-missing";
    if (
      host.config.kind === "ssh" &&
      !sshReachable &&
      failure.kind !== "auth-required" &&
      failure.kind !== "host-key" &&
      failure.kind !== "timeout"
    ) {
      const cachedTelemetry = peekHostTelemetry(user.id, host.id);
      const cachedCodex = latestProviderProbe(user.id, host.id, "codex");
      const knownReachable =
        (cachedTelemetry &&
          (cachedTelemetry.status === "fresh" ||
            (cachedTelemetry.status === "stale" && cachedTelemetry.sampledAt !== null))) ||
        cachedCodex?.availability === "missing" ||
        cachedCodex?.availability === "available";
      if (knownReachable) {
        sshReachable = true;
        if (cachedCodex?.availability === "missing") {
          const refreshed = await probeProvider(user.id, host, "codex", { force: true }).catch(
            () => null,
          );
          if (!refreshed || refreshed.availability === "missing") {
            failure = { kind: "cli-missing", detail: "codex CLI was not found on the host" };
          }
        }
      } else {
        const sshCheck = await runRemoteAsync(host.config, ["true"], 4_000, 4).catch(() => null);
        if (sshCheck?.ok) {
          sshReachable = true;
          const refreshed = await probeProvider(user.id, host, "codex", { force: true }).catch(
            () => null,
          );
          if (!refreshed || refreshed.availability === "missing") {
            failure = { kind: "cli-missing", detail: "codex CLI was not found on the host" };
          }
        }
      }
    }
    res.json({
      ok: false,
      sshReachable,
      detail: failure.detail,
      latencyMs: Date.now() - started,
      code: "upstream_failed",
      kind: failure.kind,
      lastErrorAt: connection.state.lastErrorAt,
    });
  }
});

/**
 * Explicit, bounded, read-only `<cli> --version` probe for one Provider on one
 * local or SSH Host. Nothing is written on the target. GET descriptor routes
 * stay passive and only surface the cached result.
 *
 * `force` defaults to true so existing explicit probes keep refreshing. An
 * automatic readiness check may send `{ "force": false }` to reuse the one
 * minute cache instead of launching another SSH CLI probe on every dialog
 * open; an empty cache still probes once.
 */
hostsRouter.post("/:id/providers/:provider/probe", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  const provider = String(req.params.provider) as ProviderId;
  if (!PROVIDER_IDS.includes(provider)) {
    res.status(404).json({ error: "provider not found", code: "not_found" });
    return;
  }
  if (host.config.enabled === false) {
    res.status(409).json({
      error: "host is disabled",
      code: "conflict",
      kind: "disabled",
    });
    return;
  }
  if (!enabledHostProviders(host.config).includes(provider)) {
    res.status(409).json({
      error: `${provider} is disabled for this Host`,
      code: "provider_disabled",
      kind: "provider-disabled",
    });
    return;
  }
  if (host.config.kind !== "local" && host.config.kind !== "ssh") {
    res.status(409).json({
      error: "provider probing is not available for this Host type",
      code: "conflict",
      kind: "unsupported",
    });
    return;
  }
  const body = req.body as Record<string, unknown> | undefined;
  const force = !(body && typeof body === "object" && body.force === false);
  try {
    res.json({
      hostId: host.id,
      ...await probeProvider(user.id, host, provider, { force }),
    });
  } catch (error) {
    res.status(502).json({
      error: redactAbsolutePaths((error as Error).message) ?? "provider probe failed",
      code: "upstream_failed",
    });
  }
});
