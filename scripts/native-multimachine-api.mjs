import { setTimeout as delay } from "node:timers/promises";

import { sanitizeDiagnosticText } from "./native-multimachine-acceptance-config.mjs";

export const ACCEPTANCE_OK_PROMPT =
  "SOVREL_ACCEPTANCE_OK: Reply with exactly ACCEPT-742 and no other text.";
export const ACCEPTANCE_HOLD_PROMPT =
  "SOVREL_ACCEPTANCE_HOLD: Before replying, run `sleep 30` and wait for it to complete. " +
  "Do not skip the command.";

const ALLOWED_RECEIPT_STATES = new Set([
  "accepted",
  "queued",
  "dispatched",
  "delivered",
  "steered",
  "interrupted",
]);
const TERMINAL_SETTLEMENT_STATES = new Set([
  "completed",
  "failed",
  "canceled",
  "outcome_unknown",
]);

export class AcceptanceApiError extends Error {
  constructor(message, { stage = "api", code = "api_failed", status = null } = {}) {
    super(sanitizeDiagnosticText(message));
    this.name = "AcceptanceApiError";
    this.stage = stage;
    this.code = code;
    this.status = status;
  }
}

export function normalizeText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function responseJson(response) {
  return response.body && typeof response.body === "object" ? response.body : null;
}

function cookieHeader(jar) {
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
}

function absorbCookies(response, jar) {
  const values = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie")].filter(Boolean);
  for (const raw of values) {
    const pair = String(raw).split(";", 1)[0] ?? "";
    const separator = pair.indexOf("=");
    if (separator > 0) jar.set(pair.slice(0, separator), pair.slice(separator + 1));
  }
}

export function createAcceptanceApiClient(
  baseUrl,
  { fetcher = fetch, defaultTimeoutMs = 60_000, maxBodyBytes = 1024 * 1024 } = {},
) {
  const jar = new Map();
  const root = String(baseUrl).replace(/\/+$/, "");

  async function request(route, {
    method = "GET",
    body,
    timeoutMs = defaultTimeoutMs,
    headers = {},
  } = {}) {
    const response = await fetcher(`${root}${route}`, {
      method,
      headers: {
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(jar.size > 0 ? { Cookie: cookieHeader(jar) } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    absorbCookies(response, jar);
    const raw = await response.text();
    const bounded = raw.length > maxBodyBytes ? raw.slice(0, maxBodyBytes) : raw;
    let parsed = null;
    try {
      parsed = bounded ? JSON.parse(bounded) : null;
    } catch {
      parsed = null;
    }
    return { status: response.status, ok: response.ok, body: parsed, text: bounded, headers: response.headers };
  }

  async function requireStatus(route, options, expected, stage) {
    let response;
    try {
      response = await request(route, options);
    } catch (error) {
      throw new AcceptanceApiError(
        `${stage}: request failed (${sanitizeDiagnosticText(error?.message ?? error)})`,
        { stage, code: "request_failed" },
      );
    }
    if (!expected.includes(response.status)) {
      const body = responseJson(response);
      const code = body?.code ?? body?.error ?? `http_${response.status}`;
      const detail = body?.reasonCode
        ? ` (${sanitizeDiagnosticText(body.reasonCode)}`
          + `${body.retryable === true ? ", retryable" : ""}`
          + `${typeof body.elapsedMs === "number" ? `, ${body.elapsedMs} ms` : ""})`
        : "";
      throw new AcceptanceApiError(
        `${stage}: HTTP ${response.status} ${sanitizeDiagnosticText(code)}${detail}`,
        { stage, code: `http_${response.status}`, status: response.status },
      );
    }
    return response;
  }

  async function setupAndLogin({ username, password }) {
    const setup = await request("/api/auth/setup-status");
    if (!setup.ok) {
      throw new AcceptanceApiError(`auth setup status failed: HTTP ${setup.status}`, {
        stage: "gateway-auth",
        code: "setup_status_failed",
        status: setup.status,
      });
    }
    const localOwnerMode = setup.body?.localOwnerMode === true;
    if (localOwnerMode) {
      return { setupRequired: false, authMode: "local-owner" };
    }
    const required = setup.body?.required === true;
    if (required) {
      await requireStatus(
        "/api/auth/setup",
        { method: "POST", body: { username, password } },
        [200, 201],
        "gateway-auth",
      );
    }
    await requireStatus(
      "/api/auth/login",
      { method: "POST", body: { username, password } },
      [200],
      "gateway-auth",
    );
    return { setupRequired: required, authMode: "session" };
  }

  async function streamSse(route, { predicate, timeoutMs = defaultTimeoutMs, headers = {} }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const events = [];
    try {
      const response = await fetcher(`${root}${route}`, {
        headers: {
          Accept: "text/event-stream",
          ...(jar.size > 0 ? { Cookie: cookieHeader(jar) } : {}),
          ...headers,
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new AcceptanceApiError(`SSE HTTP ${response.status}`, {
          stage: "sse",
          code: `http_${response.status}`,
          status: response.status,
        });
      }
      if (!response.body) throw new AcceptanceApiError("SSE response has no body", { stage: "sse" });
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, "\n");
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const raw = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf("\n\n");
          let event = "message";
          let id = null;
          const data = [];
          for (const line of raw.split("\n")) {
            if (!line || line.startsWith(":")) continue;
            const separator = line.indexOf(":");
            if (separator < 0) continue;
            const field = line.slice(0, separator);
            const value = line.slice(separator + 1).replace(/^ /, "");
            if (field === "event") event = value;
            else if (field === "id") id = value;
            else if (field === "data") data.push(value);
          }
          if (data.length === 0) continue;
          let parsed = null;
          try {
            parsed = JSON.parse(data.join("\n"));
          } catch {
            parsed = data.join("\n");
          }
          const entry = { event, id, data: parsed };
          events.push(entry);
          if (predicate && predicate(entry, events)) {
            controller.abort();
            return events;
          }
        }
      }
      if (predicate) throw new AcceptanceApiError("SSE ended before the expected event", { stage: "sse", code: "sse_eof" });
      return events;
    } catch (error) {
      if (error instanceof AcceptanceApiError) throw error;
      if (controller.signal.aborted && predicate) {
        throw new AcceptanceApiError("SSE predicate did not settle before timeout", {
          stage: "sse",
          code: "sse_timeout",
        });
      }
      throw new AcceptanceApiError(`SSE request failed: ${sanitizeDiagnosticText(error?.message ?? error)}`, {
        stage: "sse",
        code: "sse_failed",
      });
    } finally {
      clearTimeout(timer);
    }
  }

  return { baseUrl: root, request, requireStatus, setupAndLogin, streamSse, jar };
}

export async function waitFor(read, {
  timeoutMs = 30_000,
  intervalMs = 200,
  label = "condition",
  stage = "wait",
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value !== undefined && value !== null && value !== false) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(intervalMs);
  }
  throw new AcceptanceApiError(`${label} did not settle before timeout`, {
    stage,
    code: "timeout",
    status: null,
    ...(lastError ? { message: `${label}: ${sanitizeDiagnosticText(lastError.message)}` } : {}),
  });
}

function sequenceValid(events, { contiguous = true } = {}) {
  let previous = null;
  for (const entry of events ?? []) {
    const envelope = entry?.envelope ?? entry;
    const sequence = envelope?.sequence;
    if (!Number.isSafeInteger(sequence) || sequence < 0) return false;
    if (previous !== null && (sequence <= previous || (contiguous && sequence !== previous + 1))) {
      return false;
    }
    previous = sequence;
  }
  return true;
}

function lastAssistantText(turns) {
  for (const turn of [...(turns ?? [])].reverse()) {
    for (const item of [...(turn.items ?? [])].reverse()) {
      if (item?.type === "agentMessage" && normalizeText(item.text)) {
        return normalizeText(item.text);
      }
    }
  }
  return null;
}

export function validateProjectionResponse(response, expectedText = null) {
  const body = response?.body ?? response;
  const snapshot = body?.snapshot;
  const events = body?.events ?? [];
  const projection = snapshot?.projection;
  const turns = snapshot?.turns ?? [];
  const finalText = lastAssistantText(turns);
  const finalEvent = events.find((entry) => entry?.envelope?.type === "final");
  const completedEvent = events.find((entry) => entry?.envelope?.type === "turn.completed");
  const idleStatus = events.find((entry) =>
    entry?.envelope?.type === "status" && entry?.envelope?.phase === "idle");
  const finalIndex = events.findIndex((entry) => entry?.envelope?.type === "final");
  const idleIndex = events.findIndex((entry) =>
    entry?.envelope?.type === "status" && entry?.envelope?.phase === "idle");
  const checks = {
    hasIdleSnapshot: snapshot?.session?.status === "idle" && projection?.phase === "idle",
    activeTurnCleared: projection?.activeTurnId === null,
    finalAssistantVisible: Boolean(finalText),
    finalTextMatches: expectedText === null || normalizeText(expectedText) === finalText,
    orderedSequences: sequenceValid(events),
    hasFinalEvent: Boolean(finalEvent?.envelope?.terminal),
    finalEvidence: finalEvent?.envelope?.terminalEvidence === "final_assistant",
    completedBeforeIdle: Boolean(completedEvent) && finalIndex >= 0
      && idleIndex > finalIndex && Boolean(idleStatus),
    watermarkMatches: body?.nextCursor === projection?.watermark,
  };
  return {
    ok: Object.values(checks).every(Boolean),
    checks,
    finalText,
    watermark: projection?.watermark ?? null,
    eventCount: events.length,
    phase: projection?.phase ?? null,
    sessionStatus: snapshot?.session?.status ?? null,
  };
}

export function validateMessageResponse(record, eventsResponse, expectedText = null) {
  const receipt = record?.receipt?.state ?? null;
  const settlement = record?.settlement?.state ?? null;
  const events = eventsResponse?.events ?? [];
  const finalActivity = record?.settlement?.finalActivity?.text
    ?? [...events].reverse().find((entry) => entry?.finalActivity?.text)?.finalActivity?.text
    ?? null;
  const checks = {
    receiptKnown: ALLOWED_RECEIPT_STATES.has(receipt),
    settlementTerminal: TERMINAL_SETTLEMENT_STATES.has(settlement),
    receiptNotCompletion: receipt !== "completed",
    finalActivityPresent: Boolean(normalizeText(finalActivity)),
    finalTextMatches: expectedText === null || normalizeText(finalActivity) === normalizeText(expectedText),
    orderedEvents: sequenceValid(events),
    terminalEvents: eventsResponse?.terminal === true,
  };
  return {
    ok: Object.values(checks).every(Boolean),
    checks,
    receiptState: receipt,
    settlementState: settlement,
    finalText: finalActivity,
    eventCount: events.length,
    finalActivityState: record?.settlement?.finalActivity?.state ?? null,
  };
}

export function validateTrustedTps(speedResponse) {
  const trusted = speedResponse?.trustedTps;
  const keys = ["provider", "display", "endToEnd"];
  const metrics = {};
  for (const key of keys) {
    const metric = trusted?.[key];
    const value = typeof metric?.value === "number" && Number.isFinite(metric.value)
      ? metric.value
      : null;
    metrics[key] = {
      present: Boolean(metric),
      state: metric?.state ?? "missing",
      value,
      source: metric?.source ?? null,
      reason: metric?.reason ?? null,
      tokens: typeof metric?.tokens === "number" ? metric.tokens : null,
      windowMs: typeof metric?.windowMs === "number" ? metric.windowMs : null,
    };
  }
  const available = keys.every((key) => metrics[key].state === "available" && metrics[key].value !== null);
  const endToEndAvailable = ["available", "stale"].includes(metrics.endToEnd.state)
    && metrics.endToEnd.value !== null;
  const displayStateValid = ["available", "stale", "unavailable"].includes(metrics.display.state);
  const requiredAvailable = endToEndAvailable && displayStateValid;
  return {
    available,
    requiredAvailable,
    present: keys.every((key) => metrics[key].present),
    metrics,
  };
}

function hostRow(hostsResponse, hostId) {
  return hostsResponse?.body?.hosts?.find((entry) => entry.id === hostId) ?? null;
}

async function ensureHostReady(client, hostId, timeoutMs) {
  return waitFor(async () => {
    const response = await client.request("/api/hosts");
    if (!response.ok) return null;
    const row = hostRow(response, hostId);
    if (!row) return null;
    if (row.codexCompatibility?.status === "checking") return null;
    return row;
  }, { timeoutMs, stage: "host-readiness", label: "Host compatibility/readiness" });
}

function workspaceVerified(response) {
  return response?.body?.verification?.state === "verified"
    || response?.body?.workspace?.verification?.state === "verified"
    || response?.body?.workspace?.verificationContext?.state === "verified";
}

export async function runHostFlow(client, {
  config,
  runId,
  timeoutMs = 60_000,
}) {
  const created = await client.requireStatus(
    "/api/hosts",
    {
      method: "POST",
      body: {
        name: `Acceptance ${runId}`,
        kind: "ssh",
        sshTarget: `${config.user}@${config.host}`,
        ...(config.port ? { sshPort: config.port } : {}),
        sshKeyPath: config.sshKeyPath,
        sshKnownHostsPath: config.knownHostsPath,
        codexSshTransport: config.appServer === "proxy" ? "proxy" : "managed-websocket",
        codexHome: config.codexHome,
        codexBin: config.codexBin,
        providers: ["codex"],
      },
    },
    [200, 201],
    "host-create",
  );
  const hostId = String(created.body?.host?.id ?? "");
  if (!hostId) throw new AcceptanceApiError("Host create returned no identity", { stage: "host-create", code: "missing_identity" });

  const probeResponse = await client.request(`/api/hosts/${hostId}/probe`, { method: "POST" });
  const probe = probeResponse.body ?? {};
  if (!probe.sshReachable || !probe.ok) {
    throw new AcceptanceApiError(
      `Host probe failed: ${sanitizeDiagnosticText(probe.kind ?? probe.code ?? "unreachable")}`,
      { stage: "host-readiness", code: "host_probe_failed", status: probeResponse.status },
    );
  }
  const host = await ensureHostReady(client, hostId, timeoutMs);
  const compatibility = host.codexCompatibility;
  if (compatibility?.status === "incompatible") {
    throw new AcceptanceApiError(
      `Codex compatibility rejected: ${sanitizeDiagnosticText(compatibility.errorCode ?? compatibility.message ?? "incompatible")}`,
      { stage: "provider-compatibility", code: "codex_incompatible" },
    );
  }
  if (compatibility?.status !== "compatible") {
    throw new AcceptanceApiError("Host never reached compatible provider state", {
      stage: "provider-compatibility",
      code: "codex_not_compatible",
    });
  }
  if (host.status !== "online") {
    throw new AcceptanceApiError(`Host status is ${sanitizeDiagnosticText(host.status)}`, {
      stage: "host-readiness",
      code: "host_not_online",
    });
  }

  const telemetryResponse = await waitFor(async () => {
    const response = await client.request(`/api/hosts/${hostId}/telemetry?fresh=1`);
    if (!response.ok) return null;
    const telemetry = response.body?.telemetry;
    return telemetry?.status === "fresh" ? response : null;
  }, { timeoutMs, stage: "telemetry", label: "fresh Host telemetry" });
  const telemetry = telemetryResponse.body?.telemetry;

  let workspaceResponse = await client.request("/api/workspaces", {
    method: "POST",
    body: { hostId, cwd: config.workspace, branch: config.branch },
  });
  if (workspaceResponse.status === 409) {
    const listed = await client.request("/api/workspaces");
    const existing = listed.body?.workspaces?.find((entry) => entry.hostId === hostId && entry.cwd === config.workspace);
    if (!existing) {
      throw new AcceptanceApiError("Workspace already exists but could not be resolved", {
        stage: "workspace",
        code: "workspace_conflict",
      });
    }
    workspaceResponse = { status: 200, ok: true, body: { workspace: existing } };
  } else if (![200, 201].includes(workspaceResponse.status)) {
    throw new AcceptanceApiError(`Workspace create failed: HTTP ${workspaceResponse.status}`, {
      stage: "workspace",
      code: "workspace_failed",
    });
  }
  const workspaceId = String(workspaceResponse.body?.workspace?.id ?? "");
  if (!workspaceId) throw new AcceptanceApiError("Workspace create returned no id", { stage: "workspace" });
  const verifyResponse = await client.request(`/api/workspaces/${workspaceId}/verify`, { method: "POST" });
  if (!verifyResponse.ok || !workspaceVerified(verifyResponse)) {
    throw new AcceptanceApiError(
      `Workspace verification failed: ${sanitizeDiagnosticText(verifyResponse.body?.code ?? `HTTP ${verifyResponse.status}`)}`,
      { stage: "path-verification", code: "path_unverified" },
    );
  }

  const sessionResponse = await client.requireStatus(
    `/api/hosts/${hostId}/sessions`,
    {
      method: "POST",
      body: { provider: "codex", workspaceId, permission: "workspace" },
    },
    [200, 201],
    "session-create",
  );
  const sessionId = String(sessionResponse.body?.sessionId ?? sessionResponse.body?.session?.id ?? "");
  if (!sessionId) throw new AcceptanceApiError("Session create returned no id", { stage: "session-create" });

  await client.request(`/api/hosts/${hostId}/sessions?limit=20&live=1`);
  const targetResponse = await waitFor(async () => {
    const response = await client.request(
      `/api/agent-messages/targets?hostId=${encodeURIComponent(hostId)}&providerId=codex&fresh=1`,
    );
    if (!response.ok) return null;
    const target = response.body?.targets?.find((entry) => entry.identity?.sessionId === sessionId);
    return target ? response : null;
  }, { timeoutMs, stage: "message-target", label: "live agent-message target" });
  const mention = targetResponse.body?.readOnlyContextMention;
  if (mention?.channel !== "read-only-context" || mention?.readOnly !== true) {
    throw new AcceptanceApiError("Live message target did not preserve the read-only @host boundary", {
      stage: "message-target",
      code: "context_boundary_failed",
    });
  }
  const target = targetResponse.body.targets.find((entry) => entry.identity?.sessionId === sessionId);

  return {
    hostId,
    hostName: `Acceptance ${runId}`,
    sshReachable: true,
    hostStatus: host.status,
    compatibility: {
      status: compatibility.status,
      errorCode: compatibility.errorCode ?? null,
    },
    telemetry: {
      status: telemetry?.status,
      hasCpu: typeof telemetry?.cpuPercent === "number",
      hasMemory: Boolean(telemetry?.memory),
      hasDisk: Boolean(telemetry?.disk),
    },
    workspaceId,
    workspaceVerified: true,
    sessionId,
    target,
    targetTitle: target.title ?? "",
  };
}

async function projection(client, hostId, sessionId, timeoutMs) {
  const detail = await client.request(
    `/api/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}?fresh=1&turns=8`,
    { timeoutMs: Math.min(timeoutMs, 10_000) },
  ).catch(() => null);
  if (detail?.ok && detail.body?.projection) {
    return {
      snapshot: { projection: detail.body.projection },
      events: [],
    };
  }
  const response = await client.request(
    `/api/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/projection?cursor=0`,
    { timeoutMs },
  );
  return response.status === 200 ? response.body : null;
}

async function initializeProjection(client, hostId, sessionId, timeoutMs) {
  const response = await client.request(
    `/api/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}?fresh=1&turns=8`,
    { timeoutMs: Math.min(timeoutMs, 10_000) },
  );
  if (!response.ok || !response.body?.projection) {
    throw new AcceptanceApiError("initial session projection could not be observed", {
      stage: "interrupt-start",
      code: "projection_init_failed",
      status: response.status,
    });
  }
  return response.body;
}

export async function runInterruptRecovery(client, {
  hostId,
  sessionId,
  timeoutMs = 60_000,
}) {
  await initializeProjection(client, hostId, sessionId, timeoutMs);
  const started = await client.requireStatus(
    `/api/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/messages`,
    {
      method: "POST",
      body: { text: ACCEPTANCE_HOLD_PROMPT, permission: "workspace" },
    },
    [200, 202],
    "interrupt-start",
  );
  const active = await waitFor(async () => {
    const body = await projection(client, hostId, sessionId, 10_000);
    const current = body?.snapshot?.projection;
    return current?.activeTurnId
      ? { turnId: current.activeTurnId, phase: current.phase }
      : null;
  }, { timeoutMs, stage: "interrupt-start", intervalMs: 1_000, label: "active remote turn" });

  const interrupt = await client.request(
    `/api/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/interrupt`,
    { method: "POST", body: { turnId: active.turnId }, timeoutMs: 30_000 },
  );
  if (!interrupt.ok || interrupt.body?.ok !== true) {
    throw new AcceptanceApiError(
      `Interrupt failed: ${sanitizeDiagnosticText(interrupt.body?.code ?? `HTTP ${interrupt.status}`)}`,
      { stage: "interrupt", code: "interrupt_failed", status: interrupt.status },
    );
  }
  const settled = await waitFor(async () => {
    const body = await projection(client, hostId, sessionId, 10_000);
    const current = body?.snapshot?.projection;
    if (!current || current.activeTurnId !== null) return null;
    if (!["idle", "failed", "canceled"].includes(current.phase)) return null;
    return { phase: current.phase, body };
  }, { timeoutMs, stage: "interrupt", intervalMs: 1_000, label: "interrupted turn settlement" });
  const hostList = await client.request("/api/hosts");
  const host = hostList.body?.hosts?.find((entry) => entry.id === hostId);
  if (host?.status !== "online" || host?.codexCompatibility?.status !== "compatible") {
    throw new AcceptanceApiError("Host did not remain usable after interrupt recovery", {
      stage: "interrupt-recovery",
      code: "host_unusable_after_interrupt",
    });
  }
  return {
    turnId: active.turnId,
    interruptOk: true,
    terminalPhase: settled.phase,
    activeTurnCleared: true,
    hostOnline: true,
    recoveryProved: true,
    startedTurnId: started.body?.turnId ?? null,
  };
}

export async function verifyAcceptanceApi(client, {
  hostId,
  sessionId,
  messageId,
  expectedFinalText,
  timeoutMs = 60_000,
}) {
  const messageResponse = await client.requireStatus(
    `/api/agent-messages/${encodeURIComponent(messageId)}`,
    {},
    [200],
    "message-verify",
  );
  const record = messageResponse.body?.message;
  if (!record) throw new AcceptanceApiError("Message record missing", { stage: "message-verify" });
  const eventsResponse = await client.requireStatus(
    `/api/agent-messages/${encodeURIComponent(messageId)}/events?cursor=0`,
    {},
    [200],
    "message-events",
  );
  const messageValidation = validateMessageResponse(record, eventsResponse.body, expectedFinalText);

  const projectionResponse = await client.requireStatus(
    `/api/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/projection?cursor=0`,
    {},
    [200],
    "projection-verify",
  );
  const projectionValidation = validateProjectionResponse(projectionResponse, record?.settlement?.finalActivity?.text ?? expectedFinalText);

  const detailResponse = await client.requireStatus(
    `/api/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}?fresh=1&turns=80`,
    {},
    [200],
    "detail-verify",
  );
  const detail = detailResponse.body ?? {};
  const detailText = lastAssistantText(detail.turns);
  const detailStatus = detail.session?.status ?? null;
  const detailValidation = {
    ok: detailStatus === "idle" && Boolean(detailText)
      && normalizeText(detailText) === normalizeText(record?.settlement?.finalActivity?.text ?? expectedFinalText),
    status: detailStatus,
    finalTextMatches: normalizeText(detailText) === normalizeText(record?.settlement?.finalActivity?.text ?? expectedFinalText),
    source: detail.source ?? "session-detail",
  };

  const sseEvents = await client.streamSse(
    `/api/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/stream`,
    {
      timeoutMs,
      predicate: (entry) => entry.event === "snapshot"
        && entry.data?.session?.status === "idle"
        && entry.data?.projection?.phase === "idle",
    },
  );
  const snapshotEntry = sseEvents.find((entry) => entry.event === "snapshot");
  const sseSnapshot = snapshotEntry?.data ?? {};
  const sseText = lastAssistantText(sseSnapshot.turns);
  const sseValidation = {
    ok: sseSnapshot.session?.status === "idle"
      && sseSnapshot.projection?.phase === "idle"
      && Boolean(sseText)
      && normalizeText(sseText) === normalizeText(record?.settlement?.finalActivity?.text ?? expectedFinalText),
    status: sseSnapshot.session?.status ?? null,
    phase: sseSnapshot.projection?.phase ?? null,
    watermark: sseSnapshot.projection?.watermark ?? null,
    finalTextMatches: normalizeText(sseText) === normalizeText(record?.settlement?.finalActivity?.text ?? expectedFinalText),
  };

  const speedResponse = await client.requireStatus("/api/usage/speed", {}, [200], "tps-verify");
  const tps = validateTrustedTps(speedResponse.body);
  const converged = messageValidation.ok && projectionValidation.ok
    && detailValidation.ok && sseValidation.ok;

  return {
    ok: converged && tps.present,
    converged,
    tps,
    message: {
      messageId,
      ...messageValidation,
    },
    projection: projectionValidation,
    detail: detailValidation,
    sse: sseValidation,
    finalTextBytes: Buffer.byteLength(normalizeText(record?.settlement?.finalActivity?.text ?? ""), "utf8"),
  };
}
