import express, { type Request, type Response } from "express";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import zlib from "node:zlib";
import { BoundedCache } from "./boundedCache.js";
import {
  getLocalIpcStatus,
  isLocalIpcEnabled,
  LocalIpcError,
  startLocalIpcServer,
  type LocalIpcHandle,
} from "./localIpc.js";
import {
  DEFAULT_MEMORY_RECLAIM_BUDGETS,
  getMemoryReclaimStats,
  runMemoryReclaim,
  startMemoryReclaimLoop,
  stopMemoryReclaimLoop,
} from "./memoryReclaim.js";
import { registerBuiltinCacheReclaimTargets } from "./sessionReclaimTargets.js";
import { pruneAllStorageDirLedgers } from "./db/deviceStorageSchema.js";
import {
  buildBoundedWsServerOptions,
  DEFAULT_WS_AGENT_MAX_PAYLOAD_BYTES,
} from "./wsCompression.js";
import {
  bindAgentSocketLifecycle,
  createBufferedBodyMiddleware,
  decodeAgentGzFrame,
  logTransportDiagnostic,
} from "./transportLimits.js";
import { currentUser, maybeRefreshSessionCookie, requireAdmin, requireUser } from "./auth.js";
import {
  agentSessionByToken,
  dropAgentSocket,
  handleAgentFrame,
  isAgentSessionBound,
  pollAgentFrames,
  registerAgentSocket,
} from "./agents.js";
import { bootstrapAdmin, authRouter, usersRouter } from "./routes/auth.js";
import { checkpointDatabase, readDbStorageStats } from "./db/core.js";
import { getRuntimeMetricsSnapshot, runtimeMetricsMiddleware, startRuntimeMetrics, stopRuntimeMetrics } from "./runtimeMetrics.js";
import { agentsRouter } from "./routes/agents.js";
import { hostsRouter } from "./routes/hosts.js";
import { paseoImportRouter } from "./routes/paseoImport.js";
import { sshConfigRouter } from "./routes/sshConfig.js";
import { hostFilesRouter } from "./routes/hostFiles.js";
import { slashCommandsRouter } from "./routes/slashCommands.js";
import { schedulesRouter } from "./routes/schedules.js";
import { gitWorktreeSettingsRouter, gitWorktreesRouter } from "./routes/gitWorktrees.js";
import { deviceStorageRouter } from "./routes/deviceStorage.js";
import { voiceRouter, voiceSettingsRouter } from "./routes/voiceStt.js";
import { voiceDuplexRouter } from "./voice/router.js";
import { imageStudioRouter } from "./routes/imageStudio.js";
import { automationRouter } from "./automation/router.js";
import { meetingsRouter } from "./meetings/router.js";
import { ensureMeetingsSchema } from "./meetings/store.js";
import { mountRecapSubsystem } from "./recap/bootstrap.js";
import { createMobileIdentityRouter } from "./routes/mobileIdentity.js";
import { createModelGatewayRouter } from "./routes/modelGateway.js";
import { quickWindowRouter } from "./routes/quickWindow.js";
import { handlePmCatalogRequest, pmRouter } from "./routes/pm.js";
import {
  closeWindowsPinnedImageReaderHost,
  prewarmWindowsPinnedImageReader,
} from "./windowsPinnedImageReader.js";
import { startScheduleEngine, stopScheduleEngine } from "./schedules/engine.js";
import { startProjectAutomation, stopProjectAutomation } from "./pm/automation/runtime.js";
import { closeAllProjectDocumentIndexes } from "./pm/documentIndexRegistry.js";
import { mediaRouter } from "./routes/media.js";
import { requestsRouter } from "./routes/requests.js";
import { sessionsRouter } from "./routes/sessions.js";
import { claudeResumeRouter, claudeSettingsRouter } from "./routes/claudeResume.js";
import { toolPolicyRouter } from "./routes/toolPolicy.js";
import { handoffRouter } from "./routes/handoff.js";
import { agentMessagesRouter } from "./routes/agentMessages.js";
import { checkpointsRouter } from "./routes/checkpoints.js";
import {
  serviceHostProxy,
  serviceProxyRouter,
  serviceRefererProxy,
  serviceStatusRouter,
  servicesRouter,
} from "./routes/services.js";
import { agyRouter } from "./routes/agy.js";
import { projectsRouter } from "./routes/projects.js";
import { workspaceLifecycleRouter } from "./routes/workspaceArchivePreflight.js";
import { taskWorkspacesRouter } from "./routes/taskWorkspaces.js";
import { memoryRouter } from "./routes/memory.js";
import { conversationsRouter } from "./routes/conversations.js";
import { sessionRelationsRouter } from "./routes/sessionRelations.js";
import { tasksRouter } from "./routes/tasks.js";
import { forksRouter } from "./routes/forks.js";
import { sideChatsRouter } from "./routes/sideChats.js";
import { delegationsRouter } from "./routes/delegations.js";
import { delegationBatchRouter } from "./routes/delegationBatch.js";
import { internalDelegationsRouter } from "./routes/internalDelegations.js";
import { delegationDispatchRouter } from "./routes/delegationDispatch.js";
import { delegationRuntimeRouter } from "./routes/delegationRuntime.js";
import { delegationWorkerRouter } from "./routes/delegationWorker.js";
import { delegationReviewsRouter } from "./routes/delegationReviews.js";
import { providersRouter } from "./routes/providers.js";
import { profilesRouter } from "./routes/profiles.js";
import { cliNativeConfigsRouter } from "./routes/cliNativeConfigs.js";
import { secretBundlesRouter } from "./routes/secretBundles.js";
import { pluginsRouter } from "./routes/plugins.js";
import { usageRouter } from "./routes/usage.js";
import { installSessionProjectionTpsBridge } from "./usage/sessionProjectionTpsBridge.js";
import { relayQuotaRouter } from "./routes/relayQuota.js";
import { mcpSkillsRouter } from "./routes/mcpSkills.js";
import { createExternalMcpRouter, createMcpTokensRouter } from "./mcpServer/router.js";
import { vaultRouter } from "./routes/vault.js";
import { gitRouter } from "./routes/git.js";
import { providerAccountsRouter } from "./routes/providerAccounts.js";
import {
  startAutoSwitchDaemon,
  stopAutoSwitchDaemon,
} from "./accounts/autoSwitchDaemon.js";
import { handleServiceUpgrade, serviceSocketServer } from "./serviceSockets.js";
import {
  closeCodexTerminals,
  codexTerminalRouter,
  handleCodexTerminalUpgrade,
} from "./codexTerminal.js";
import {
  claudeTerminalRouter,
  closeClaudeTerminals,
  handleClaudeTerminalUpgrade,
} from "./claudeTerminal.js";
import { shellTerminalRouter } from "./routes/terminal.js";
import { closeShellTerminals, handleShellTerminalUpgrade } from "./terminalShell.js";
import { closeAllAcpSessions } from "./providers/acp.js";
import { closeAllLocalAgyResumeTurns } from "./providers/agy/localResume.js";
import { closeAllLocalClaudeResumeTurns } from "./providers/claude/localResume.js";
import { closeAllEphemeralCodexTurns } from "./providers/codex/ephemeralTurn.js";
import { stopDelegationSupervisor } from "./delegationSupervisor.js";
import { env, loadSecret } from "./env.js";
import { resolveContainedWebFile } from "./webRoot.js";
import { apiErrorContract, apiErrorHandler } from "./apiErrors.js";
import { idempotencyContract } from "./idempotency.js";
import { closeHostConnections } from "./hub.js";
import { csrfProtection } from "./csrf.js";
import { securityHeaders } from "./securityHeaders.js";
import { isLocalOwnerMode, localBrowserBoundaryMiddleware } from "./localOwner.js";
import { productVersion } from "./productVersion.js";
import {
  db,
  ensureLocalOwnerUser,
  recoverAbandonedDelegationReviewControllers,
  recoverAbandonedDelegationRuntimeRuns,
  recoverAbandonedTurnActivity,
} from "./db.js";
import { recoverCodexWorkerSummaryReturns } from "./delegationWorkerSummaryReturnStore.js";
import { initializeDelegationCapabilities } from "./delegationCapability.js";
import { ensureProfilesSchema } from "./db/profiles.js";
import { ensureSecretBundleSchema } from "./db/secretBundles.js";
import { createProductionMobileGatewayRuntime } from "./mobile/gateway/startup.js";
import { registerMobileModelGateway } from "./mobile/models/index.js";
import {
  loadSshDirectAuthorizedKeysPath,
  loadSshDirectPolicyConfig,
  readSshDirectListenerConfig,
} from "./mobile/ssh/config.js";
import { startSshDirectProtocolIngress } from "./mobile/ssh/ingress.js";
import { createSshAuthorizedKeyRouter } from "./mobile/ssh/authorizedKeysRouter.js";
import {
  attachSshDirectIngress,
  attachSshDirectRuntimePolicy,
} from "./mobile/ssh/runtimeIntegration.js";
import { SSH_DIRECT_MOBILE_PROTOCOL_PORT } from "./mobile/ssh/types.js";
import {
  createMobileRelayControlRouter,
  loadMobileRelayControlSecret,
} from "./mobile/relay/controlAuth.js";
import { readMobileProtocolFeatureGate } from "./mobile/protocol/featureGate.js";

const app = express();
app.disable("x-powered-by");
app.use(securityHeaders);
const PRODUCT_VERSION = productVersion();
const stopSessionProjectionTpsBridge = installSessionProjectionTpsBridge();
// A started turn from a previous Gateway process has no observable terminal event.
recoverAbandonedTurnActivity();
recoverAbandonedDelegationRuntimeRuns();
recoverAbandonedDelegationReviewControllers();
recoverCodexWorkerSummaryReturns();
initializeDelegationCapabilities();
ensureProfilesSchema();
ensureSecretBundleSchema();
ensureMeetingsSchema();
const mobileEnabled = readMobileProtocolFeatureGate(process.env).enabled;
const sshDirectConfig = readSshDirectListenerConfig(process.env, env.port);
if (sshDirectConfig.enabled && !mobileEnabled) {
  throw new Error("mobile_ssh_direct_requires_mobile_protocol");
}
const sshDirectPolicy = sshDirectConfig.enabled
  ? loadSshDirectPolicyConfig(process.env, {
      gatewayHttpPort: env.port,
      mobileProtocolPort: sshDirectConfig.port,
    })
  : null;
const sshDirectAuthorizedKeysPath = sshDirectConfig.enabled
  ? loadSshDirectAuthorizedKeysPath(process.env)
  : null;
const mobileRuntimeOptions = {
  database: db,
  masterSecret: loadSecret(),
  gatewayVersion: PRODUCT_VERSION,
  enabled: mobileEnabled,
  env: process.env,
  gatewayHttpPort: env.port,
  sshMobileProtocolPort: sshDirectConfig.enabled
    ? sshDirectConfig.port
    : SSH_DIRECT_MOBILE_PROTOCOL_PORT,
  ...(sshDirectConfig.enabled && sshDirectPolicy && sshDirectAuthorizedKeysPath
    ? {
        sshAuthorizedKeyProvisioning: {
          authorizedKeysPath: sshDirectAuthorizedKeysPath,
          policy: sshDirectPolicy,
          gatewayHttpPort: env.port,
          mobileProtocolPort: sshDirectConfig.port,
        },
      }
    : {}),
};
const mobileRuntime = createProductionMobileGatewayRuntime(mobileRuntimeOptions);
const modelChatService = registerMobileModelGateway(mobileRuntime, { database: db });
if (sshDirectConfig.enabled && sshDirectPolicy) {
  attachSshDirectRuntimePolicy(mobileRuntime, sshDirectPolicy, {
    gatewayHttpPort: env.port,
    mobileProtocolPort: sshDirectConfig.port,
  });
}
let mobileSshIngress:
  | Awaited<ReturnType<typeof startSshDirectProtocolIngress>>["ingress"]
  | null = null;
if (mobileRuntime.enabled) {
  try {
    await mobileRuntime.validateNoiseStartup();
  } catch (error) {
    process.stderr.write(`${JSON.stringify({
      event: "mobile_gateway_noise_sidecar_failed",
      code: error instanceof Error ? error.message.slice(0, 80) : "mobile_noise_sidecar_invalid",
    })}\n`);
    throw error;
  }
  process.stderr.write(`${JSON.stringify({
    event: "mobile_gateway_noise_sidecar_ready",
    executable: mobileRuntime.noiseExecutablePath === null ? "unavailable" : "redacted",
  })}\n`);
  if (sshDirectConfig.enabled && sshDirectPolicy) {
    try {
      const started = await startSshDirectProtocolIngress(mobileRuntime, {
        database: db,
        gatewayHttpPort: env.port,
        policy: sshDirectPolicy,
        host: sshDirectConfig.host,
        port: sshDirectConfig.port,
        maxConnections: sshDirectConfig.maxConnections,
        onAuthorizationRevoked: ({ deviceId, route }) => {
          mobileRuntime.sshAuthorizedKeyProvisioner?.removeDeviceRoute(
            deviceId,
            route,
            "authorization_revoked",
          );
        },
      });
      mobileSshIngress = started.ingress;
      attachSshDirectIngress(mobileRuntime, started.ingress);
      process.stderr.write(`${JSON.stringify({
        event: "mobile_gateway_ssh_listener_ready",
        host: started.address.address,
        port: started.address.port,
      })}\n`);
    } catch (error) {
      process.stderr.write(`${JSON.stringify({
        event: "mobile_gateway_ssh_listener_failed",
        code: error instanceof Error ? error.message.slice(0, 80) : "mobile_listener_invalid",
      })}\n`);
      throw error;
    }
  }
}
const mobileRelayControlSecret = loadMobileRelayControlSecret();
app.use(
  "/internal/mobile-relay",
  createMobileRelayControlRouter({
    secret: mobileRelayControlSecret,
    authorize: (request) => mobileRuntime.authorizeRelayJoinDigest(request),
  }),
);

// Multipart uploads are kept as a raw buffer so the media route can parse the
// single `file` field without pulling in a full multipart middleware. The same
// buffer path limits gzip and multipart bodies before they can grow unbounded.
app.use(createBufferedBodyMiddleware());

const serviceRaw = express.raw({ type: () => true, limit: "32mb" });
app.use((req: Request, res: Response, next) => {
  if (
    req.path.startsWith("/svc") ||
    /\/svc\//.test(String(req.headers.referer ?? ""))
  ) {
    serviceRaw(req, res, next);
    return;
  }
  next();
});
const globalJsonParser = express.json({ limit: "8mb" });
app.use((req: Request, res: Response, next) => {
  // Let /api/mcp/external parse with its own 256 KiB limit and JSON-RPC -32700 error handler.
  if (req.path === "/api/mcp/external" || req.path.startsWith("/api/mcp/external/")) {
    next();
    return;
  }
  globalJsonParser(req, res, next);
});

function cookies(req: Request): Record<string, string> {
  const header = req.headers.cookie;
  if (!header) return {};
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    out[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
  }
  return out;
}

app.use((req: Request, _res: Response, next) => {
  (req as Request & { cookies: Record<string, string> }).cookies = cookies(req);
  next();
});

app.use(apiErrorContract);
app.use("/api", localBrowserBoundaryMiddleware());

app.get("/api/health", (_req: Request, res: Response) => {
  res.json({ ok: true, product: "ai-agent-workspace", version: PRODUCT_VERSION });
});

app.get("/api/me", (req: Request, res: Response) => {
  const user = currentUser(req);
  if (!user) { res.status(401).json({ error: "unauthenticated" }); return; }
  maybeRefreshSessionCookie(req, res);
  res.json({ user: { id: user.id, username: user.username, role: user.role }, authMode: isLocalOwnerMode() ? "local-owner" : "session" });
});

app.use((req, res, next) => {
  (req as Request & { user?: unknown }).user = currentUser(req);
  next();
});

app.use(idempotencyContract);
app.use(csrfProtection);
app.use(serviceRefererProxy);
app.use(serviceHostProxy);

function bearer(req: Request): string {
  const header = String(req.headers.authorization ?? "");
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

// HTTP transport for agents. Cloudflare tunnels terminate and stall long-lived
// WebSockets under load; small authenticated POSTs are boringly reliable.
app.post("/api/agent/poll", (req: Request, res: Response) => {
  const token = bearer(req);
  const instanceId = String(req.headers["x-sovrel-agent-instance"] ?? "").trim();
  if (!instanceId) {
    res.status(400).json({ error: "agent instance header is required" });
    return;
  }
  const result = pollAgentFrames(token, instanceId);
  if (!result) {
    res.status(401).json({ error: "invalid agent token" });
    return;
  }
  res.json({
    agentId: result.session.agentId,
    frames: result.frames,
    needHello: result.session.hosts.size === 0,
  });
});

app.post("/api/agent/events", (req: Request, res: Response) => {
  const token = bearer(req);
  const instanceId = String(req.headers["x-sovrel-agent-instance"] ?? "").trim();
  if (!instanceId) {
    res.status(400).json({ error: "agent instance header is required" });
    return;
  }
  const session = agentSessionByToken(token, instanceId);
  if (!session) {
    res.status(401).json({ error: "invalid agent token" });
    return;
  }
  const frames = Array.isArray(req.body?.frames) ? req.body.frames : [];
  for (const frame of frames) {
    if (frame && typeof frame === "object") handleAgentFrame(session, frame as Record<string, unknown>);
  }
  if (
    frames.some(
      (frame: unknown) =>
        frame &&
        typeof frame === "object" &&
        (frame as Record<string, unknown>).t === "hello",
    ) &&
    !isAgentSessionBound(session)
  ) {
    res.status(409).json({ error: "agent instance was not accepted" });
    return;
  }
  res.json({ ok: true });
});

app.use("/api", runtimeMetricsMiddleware());
app.use("/api/auth", authRouter);
app.use("/api/users", usersRouter);
app.use("/api/agents", agentsRouter);
app.use("/api/agent-messages", agentMessagesRouter);
app.use("/api/hosts", hostsRouter);
app.use("/api/hosts", paseoImportRouter);
app.use("/api/ssh-config", sshConfigRouter);
app.use("/api/hosts", checkpointsRouter);
app.use("/api/hosts", claudeResumeRouter);
app.use("/api/hosts", handoffRouter);
app.use("/api/hosts", sessionsRouter);
app.use("/api/settings", claudeSettingsRouter);
app.use("/api/settings", toolPolicyRouter);
app.use("/api/hosts", claudeTerminalRouter);
app.use("/api/hosts", codexTerminalRouter);
app.use("/api/hosts", shellTerminalRouter);
app.use("/api/hosts", agyRouter);
app.use("/api/hosts", requestsRouter);
app.use("/api/hosts", hostFilesRouter);
app.use("/api/hosts", cliNativeConfigsRouter);
app.use("/api/hosts", slashCommandsRouter);
app.use("/api/schedules", schedulesRouter);
app.use("/api/settings", gitWorktreeSettingsRouter);
app.use("/api/hosts", gitWorktreesRouter);
app.use("/api/hosts", deviceStorageRouter);
app.use("/api/settings", voiceSettingsRouter);
app.use("/api/voice", voiceRouter);
app.use("/api/voice", voiceDuplexRouter);
app.use("/api/image-studio", imageStudioRouter);
app.use("/api/automation", automationRouter);
app.use("/api/meetings", meetingsRouter);
mountRecapSubsystem(app);
if (mobileRuntime.sshAuthorizedKeyProvisioner) {
  app.use(
    "/api/mobile/ssh/authorized-keys",
    createSshAuthorizedKeyRouter({
      provisioner: mobileRuntime.sshAuthorizedKeyProvisioner,
      requireOwner: requireUser,
      csrfProtection,
    }),
  );
}
app.use(
  "/api/mobile",
  createMobileIdentityRouter({
    service: mobileRuntime.identityService,
    requireOwner: requireUser,
    csrfProtection,
    gateway: mobileRuntime.gateway,
    enabled: () => mobileRuntime.enabled,
  }),
);
app.use("/api/model-gateway", createModelGatewayRouter({ chatService: modelChatService }));
app.use("/api/quick-window", quickWindowRouter);
app.get("/api/pm/catalog", requireUser, handlePmCatalogRequest);
app.use("/api/projects/:id/pm", pmRouter);
app.use("/api/hosts", mediaRouter);
app.use("/api/hosts", servicesRouter);
app.use("/api/hosts", gitRouter);
app.use("/api/services", serviceStatusRouter);
app.use("/api", workspaceLifecycleRouter);
app.use("/api", projectsRouter);
app.use("/api/task-workspaces", taskWorkspacesRouter);
app.use("/api", memoryRouter);
app.use("/api/sessions/forks", forksRouter);
app.use("/api/conversations", sideChatsRouter);
app.use("/api/delegations", delegationsRouter);
app.use("/api/delegations", delegationBatchRouter);
app.use("/api/delegations", delegationDispatchRouter);
app.use("/api/delegations", delegationRuntimeRouter);
app.use("/api", delegationWorkerRouter);
app.use("/api/delegation-reviews", delegationReviewsRouter);
app.use("/internal/v1", internalDelegationsRouter);
app.use("/api/sessions", sessionRelationsRouter);
app.use("/api/sessions", conversationsRouter);
app.use("/api/tasks", tasksRouter);
app.use("/api/providers", providersRouter);
app.use("/api/profiles", profilesRouter);
app.use("/api/secret-bundles", secretBundlesRouter);
app.use("/api", pluginsRouter);
app.use("/api/usage", usageRouter);
app.use("/api/usage/relay-quotas", relayQuotaRouter);
app.use("/api/mcp-skills", mcpSkillsRouter);
app.use("/api/mcp/external", createExternalMcpRouter());
app.use("/api/mcp/tokens", createMcpTokensRouter());
app.use("/api/vault", vaultRouter);
app.use("/api/provider-accounts", providerAccountsRouter);
app.get("/api/diagnostics/memory", requireAdmin, (_req: Request, res: Response) => {
  res.json({ ok: true, localIpc: getLocalIpcStatus(), memory: getMemoryReclaimStats(), db: readDbStorageStats(), runtime: getRuntimeMetricsSnapshot() });
});
app.get("/api/diagnostics/runtime", requireAdmin, (_req: Request, res: Response) => {
  res.json({ ok: true, runtime: getRuntimeMetricsSnapshot(), db: readDbStorageStats() });
});
app.post("/api/diagnostics/memory/reclaim", requireAdmin, (_req: Request, res: Response) => {
  const result = runMemoryReclaim();
  res.json({
    ok: true,
    reclaim: result,
    memory: getMemoryReclaimStats(),
  });
});
app.use("/svc", serviceProxyRouter);

app.use("/api", (_req: Request, res: Response) => {
  res.status(404).json({ error: "not found", code: "not_found" });
});
app.use(apiErrorHandler);

// Cloudflare's tunnel adds a lot of round-trip latency per asset on a cold load.
// Hash-named bundles never change, so they are cached for good; compressed
// responses cut the bundle the browser has to pull through the tunnel.
const COMPRESSIBLE: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};
const gzipCache = new BoundedCache<string, { at: number; body: Buffer }>({
  maxEntries: DEFAULT_MEMORY_RECLAIM_BUDGETS.maxGzipCacheEntries,
  maxBytes: DEFAULT_MEMORY_RECLAIM_BUDGETS.maxGzipCacheBytes,
  sizeOf: (entry) => entry.body.byteLength,
});
registerBuiltinCacheReclaimTargets(gzipCache);

app.use((req: Request, res: Response, next) => {
  if (req.method !== "GET" || req.path.startsWith("/api/")) {
    next();
    return;
  }
  if (!/gzip/i.test(String(req.headers["accept-encoding"] ?? ""))) {
    next();
    return;
  }
  const extension = path.extname(req.path).toLowerCase();
  const contentType = COMPRESSIBLE[extension];
  if (!contentType) {
    next();
    return;
  }
  const absolute = resolveContainedWebFile(env.webDir, req.path);
  if (!absolute) {
    next();
    return;
  }
  let stamp = 0;
  try {
    stamp = fs.statSync(absolute).mtimeMs;
  } catch {
    next();
    return;
  }
  const cacheKey = `${absolute}:${stamp}`;
  let cached = gzipCache.get(cacheKey);
  if (!cached) {
    cached = { at: stamp, body: zlib.gzipSync(fs.readFileSync(absolute)) };
    gzipCache.set(cacheKey, cached);
  }
  res.setHeader("Content-Type", contentType);
  res.setHeader("Content-Encoding", "gzip");
  res.setHeader("Content-Length", String(cached.body.byteLength));
  res.setHeader("Vary", "Accept-Encoding");
  res.setHeader(
    "Cache-Control",
    req.path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
  );
  res.end(cached.body);
});

app.use(express.static(env.webDir, {
  index: "index.html",
  setHeaders: (res, filePath) =>
    res.setHeader(
      "Cache-Control",
      filePath.includes("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
    ),
}));

app.get(/^\/(?!api\/).*/, (_req: Request, res: Response) => {
  res.sendFile("index.html", { root: env.webDir }, (error) => {
    if (error) res.status(404).json({ error: "frontend is not built yet" });
  });
});

bootstrapAdmin();
if (isLocalOwnerMode()) ensureLocalOwnerUser();

const server = app.listen(env.port, env.host, () => {
  process.stdout.write(`codex-hub listening on http://${env.host}:${env.port}\n`);
  if (
    process.platform === "win32" &&
    process.env.SOVREL_DISABLE_WINDOWS_IMAGE_PREWARM !== "1" &&
    process.env.SOVREL_PREWARM_WINDOWS_IMAGE_READER === "1"
  ) {
    void prewarmWindowsPinnedImageReader().catch(() => undefined);
  }
  startAutoSwitchDaemon();
  startScheduleEngine();
  startProjectAutomation();
  startMemoryReclaimLoop();
  startRuntimeMetrics();
  setTimeout(() => {
    try {
      pruneAllStorageDirLedgers(3000);
    } catch {
      /* startup ledger hygiene is best-effort */
    }
  }, 5_000).unref?.();
});

const agentSocketServer = new WebSocketServer(
  buildBoundedWsServerOptions({
    noServer: true,
    maxPayload: DEFAULT_WS_AGENT_MAX_PAYLOAD_BYTES,
  }),
);

const handleServerUpgrade = (
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): void => {
  let pathname = "/";
  let token = "";
  try {
    const url = new URL(request.url ?? "/", "http://localhost");
    pathname = url.pathname;
    token = url.searchParams.get("token") ?? "";
  } catch {
    socket.destroy();
    return;
  }
  if (handleClaudeTerminalUpgrade(request, socket, head)) return;
  if (handleCodexTerminalUpgrade(request, socket, head)) return;
  if (handleShellTerminalUpgrade(request, socket, head)) return;
  if (pathname !== "/api/agent/ws") {
    handleServiceUpgrade(request, socket, head);
    return;
  }
  agentSocketServer.handleUpgrade(request, socket, head, (ws) => {
    const session = registerAgentSocket(ws, token);
    if (!session) {
      ws.close(4401, "invalid agent token");
      return;
    }
    ws.send(JSON.stringify({ t: "welcome", agentId: session.agentId }));
    ws.on("message", (data) => {
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(String(data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (frame.t === "gz" && typeof frame.data === "string") {
        const decoded = decodeAgentGzFrame(frame.data);
        if (!decoded.ok) {
          logTransportDiagnostic("agent_ws_gzip", decoded.code, {
            encodedLength: frame.data.length,
          });
          return;
        }
        try {
          frame = JSON.parse(decoded.body.toString("utf8")) as Record<string, unknown>;
        } catch {
          return;
        }
      }
      handleAgentFrame(session, frame);
    });
    // Cloudflare and SSH relays both close idle sockets. A heartbeat keeps the
    // agent circuit warm and turns a silently dead link into a fast failure
    // instead of a 60 second request timeout.
    bindAgentSocketLifecycle(ws, () => dropAgentSocket(session.agentId, session));
  });
};

server.on("upgrade", handleServerUpgrade);

let localIpc: LocalIpcHandle | null = null;
if (isLocalIpcEnabled(process.env)) {
  try {
    localIpc = await startLocalIpcServer(app, {
      dataDir: env.dataDir,
      onUpgrade: handleServerUpgrade,
    });
    process.stderr.write(`${JSON.stringify({
      event: "local_ipc_listener_ready",
      transportKind: localIpc.transportKind,
      permissions: localIpc.permissions,
      endpointHash: localIpc.endpointHash,
    })}\n`);
  } catch (error) {
    process.stderr.write(`${JSON.stringify({
      event: "local_ipc_listener_failed",
      code: error instanceof LocalIpcError ? error.code : "local_ipc_bind_failed",
    })}\n`);
  }
}

server.keepAliveTimeout = 65_000;
server.headersTimeout = 70_000;

let shutdownStarted = false;

const shutdown = (): void => {
  if (shutdownStarted) return;
  shutdownStarted = true;

  const clients = [
    ...agentSocketServer.clients,
    ...serviceSocketServer.clients,
  ];
  closeCodexTerminals();
  closeShellTerminals();
  closeAllAcpSessions();
  closeAllLocalAgyResumeTurns();
  closeAllLocalClaudeResumeTurns();
  stopAutoSwitchDaemon();
  stopScheduleEngine();
  stopProjectAutomation();
  closeAllProjectDocumentIndexes();
  stopMemoryReclaimLoop();
  stopRuntimeMetrics();
  stopSessionProjectionTpsBridge();
  const ephemeralCodexClosed = closeAllEphemeralCodexTurns();
  const claudeTerminalsClosed = closeClaudeTerminals();
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.close(1001, "Gateway shutting down");
    } else {
      client.terminate();
    }
  }

  agentSocketServer.close();
  serviceSocketServer.close();
  const closeHttp = setTimeout(() => {
    for (const client of clients) client.terminate();
    server.closeAllConnections();
  }, 2_000);
  const forceClose = setTimeout(() => {
    process.stderr.write("Gateway shutdown exceeded its grace period; exiting.\n");
    process.exit(1);
  }, 7_000);
  const supervisorStopped = stopDelegationSupervisor(2_000);

  const serverClosed = new Promise<void>((resolve) => {
    server.close(() => {
      clearTimeout(closeHttp);
      for (const client of clients) client.terminate();
      resolve();
    });
  });
  void Promise.allSettled([
    closeHostConnections(),
    ephemeralCodexClosed,
    claudeTerminalsClosed,
    serverClosed,
    supervisorStopped,
    mobileRuntime.close(),
    mobileSshIngress?.close() ?? Promise.resolve(),
    localIpc?.close() ?? Promise.resolve(),
    closeWindowsPinnedImageReaderHost(),
  ]).then(() => {
    clearTimeout(forceClose);
    checkpointDatabase();
    process.exit(0);
  });
};

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

const control = readline.createInterface({ input: process.stdin, terminal: false });
control.on("line", (line) => {
  if (line.trim() === "shutdown") shutdown();
});
