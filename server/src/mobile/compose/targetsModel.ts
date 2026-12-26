import { agentHasRecentHeartbeat, agentSessionFor } from "../../agents.js";
import type { ProviderId, ProviderProbe } from "../../contracts.js";
import {
  getUserClaudeResumeMode,
  listHosts,
  listProjects,
  listWorkspaces,
  type HostRow,
  type WorkspaceRow,
} from "../../db.js";
import { hostProviderEnabled } from "../../hostProviderEnablement.js";
import {
  WorkspaceScopeError,
  verifiedWorkspaceScope,
  type VerifiedWorkspaceScope,
} from "../../hostPathScope.js";
import { pendingRequestsSnapshotFor } from "../../hub.js";
import { hostSupportsAgy } from "../../agy.js";
import { hostSupportsAcp } from "../../providers/acp.js";
import { latestProviderProbe } from "../../provider-probe.js";
import { providerCapabilityDescriptor } from "../../providers.js";
import type { ModelChatService } from "../../modelGateway/chat/service.js";
import { MobileProtocolError } from "../protocol/errors.js";
import { sanitizeProjectionText } from "../protocol/projectionSanitizer.js";
import type { MobileAuthContext } from "../protocol/types.js";
import type { ComposeAuthorizer } from "./authorization.js";
import {
  MOBILE_COMPOSE_MAX_ASSISTANTS,
  MOBILE_COMPOSE_MAX_CONTROL_BYTES,
  MOBILE_COMPOSE_MAX_HOSTS,
  MOBILE_COMPOSE_MAX_WORKSPACES,
  MOBILE_COMPOSE_PROVIDERS,
  type MobileComposeAssistantTarget,
  type MobileComposeCreateSupport,
  type MobileComposeHostStatus,
  type MobileComposeHostTarget,
  type MobileComposeProviderCapability,
  type MobileComposeProviderId,
  type MobileComposeTargetsResult,
  type MobileComposeWorkspaceReason,
  type MobileComposeWorkspaceTarget,
  type MobileComposeWorkspaceVerificationState,
} from "./types.js";

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const CONTROL_FORMAT_RE = /[\p{C}\p{Zl}\p{Zp}]/gu;
const URL_RE = /\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'`<>]+/gi;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g;
const IPV6_RE = /\[[0-9a-fA-F:]+\](?::\d{1,5})?/g;
const UNBRACKETED_IPV6_RE =
  /(?<![A-Za-z0-9:])(?:(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,6}:(?:[0-9a-fA-F]{1,4}:){0,5}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,7}:|::(?:[0-9a-fA-F]{1,4}:){0,6}[0-9a-fA-F]{1,4})(?![A-Za-z0-9:])/g;
const EXTRA_SECRET_RE = /\b(?:AIza[0-9A-Za-z_-]{16,}|gsk_[0-9A-Za-z]{16,}|xai-[0-9A-Za-z]{16,}|AKIA[0-9A-Z]{16})\b/g;
const MAX_RAW_LABEL_SCAN = 1_024;
const USER_AT_HOST_RE = /\b[A-Za-z0-9._-]+@[A-Za-z0-9._-]+\b/g;
const HOST_PORT_RE = /\b[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*:\d{1,5}\b/g;
const ABS_PATH_RE = /(?:[A-Za-z]:[\\/]|\\\\[^\s]+|~[\\/]|\/(?:Users|home|root|etc|var|tmp|opt|mnt|srv|private|Volumes|workspace|workspaces|projects|usr|bin|lib|data)(?:[\\/]|$))[^\s"'`<>]*/gi;
const MAX_LABEL_LEN = 80;
const MAX_BRANCH_LEN = 64;
const MAX_MODEL_LABEL_LEN = 120;

export interface ComposeTargetsDependencies {
  readonly listHosts?: typeof listHosts;
  readonly listWorkspaces?: typeof listWorkspaces;
  readonly listProjects?: typeof listProjects;
  readonly getUserClaudeResumeMode?: typeof getUserClaudeResumeMode;
  readonly verifyWorkspaceScope?: typeof verifiedWorkspaceScope;
  readonly getLatestProbe?: typeof latestProviderProbe;
  readonly getHostStatus?: (userId: string, host: HostRow) => MobileComposeHostStatus;
  readonly getImageInputSupported?: (host: HostRow, provider: ProviderId) => boolean;
  readonly hostSupportsAcp?: typeof hostSupportsAcp;
  readonly hostSupportsAgy?: typeof hostSupportsAgy;
  readonly getModelChatService?: () => ModelChatService | null;
  readonly now?: () => number;
}

export function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function isSafeOpaqueId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    SAFE_ID_RE.test(value) &&
    !hasLoneSurrogate(value)
  );
}

export function toWellFormedText(value: string): string {
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[index]! + value[index + 1]!;
        index += 1;
        continue;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    out += value[index]!;
  }
  return out;
}

export function sanitizeComposeLabel(
  raw: unknown,
  maxLength: number,
  fallback: string,
): string {
  if (typeof raw !== "string") return fallback;
  const bounded = raw.length > MAX_RAW_LABEL_SCAN ? raw.slice(0, MAX_RAW_LABEL_SCAN) : raw;
  const preCleaned = toWellFormedText(bounded)
    .replace(CONTROL_FORMAT_RE, " ")
    .replace(URL_RE, "")
    .replace(USER_AT_HOST_RE, "")
    .replace(IPV6_RE, "")
    .replace(UNBRACKETED_IPV6_RE, "")
    .replace(IPV4_RE, "")
    .replace(HOST_PORT_RE, "")
    .replace(EXTRA_SECRET_RE, "")
    .replace(ABS_PATH_RE, "");
  const cleaned = sanitizeProjectionText(preCleaned)
    .replace(CONTROL_FORMAT_RE, " ")
    .replace(/\[redacted-[^\]]+\]/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return fallback;
  return truncateWellFormed(cleaned, maxLength).trimEnd() || fallback;
}

function truncateWellFormed(value: string, maxLength: number): string {
  let out = "";
  for (const ch of value) {
    if (out.length + ch.length > maxLength) break;
    out += ch;
  }
  return out;
}

export function sanitizeWorkspaceDisplayLabel(
  workspace: WorkspaceRow,
  projectName: string | undefined,
): string {
  if (projectName && projectName.trim()) {
    const candidate = sanitizeComposeLabel(projectName, MAX_LABEL_LEN, "");
    if (candidate) return candidate;
  }
  const normalizedCwd = toWellFormedText(String(workspace.cwd ?? ""))
    .replace(/[\\/]+$/, "");
  const segments = normalizedCwd.split(/[\\/]/).filter(Boolean);
  const tail = segments.at(-1);
  if (tail && !/^[A-Za-z]:$/.test(tail)) {
    const candidate = sanitizeComposeLabel(tail, MAX_LABEL_LEN, "");
    if (candidate) return candidate;
  }
  const branch = sanitizeBranchLabel(workspace.branch);
  if (branch) return branch;
  return "Workspace";
}

function sanitizeBranchLabel(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const stripped = raw.replace(/^refs\/heads\//, "").trim();
  if (!stripped) return undefined;
  const cleaned = sanitizeComposeLabel(stripped, MAX_BRANCH_LEN, "");
  return cleaned || undefined;
}

export function resolveWireProviderId(provider: MobileComposeProviderId): ProviderId {
  return provider === "claude" ? "claude-code" : provider;
}

export function defaultComposeHostStatus(
  userId: string,
  host: HostRow,
): MobileComposeHostStatus {
  if (host.config.kind === "local") return "online";
  if (host.config.kind === "agent") {
    const session = agentSessionFor(userId, host.id);
    if (!session || !agentHasRecentHeartbeat(session)) return "offline";
    const info = session.hosts.get(host.config.agentAlias ?? "");
    if (info?.state === "online") return "online";
    if (info?.state === "offline") return "offline";
    return "unknown";
  }
  const snapshot = pendingRequestsSnapshotFor(userId, host.id);
  if (snapshot.hostStatus === "online") return "online";
  if (snapshot.hostStatus === "auth-required") return "degraded";
  return "unknown";
}

export function evaluateComposeProviderSupport(
  userId: string,
  host: HostRow,
  provider: MobileComposeProviderId,
  hostStatus: MobileComposeHostStatus,
  deps: Pick<
    ComposeTargetsDependencies,
    | "getUserClaudeResumeMode"
    | "getLatestProbe"
    | "hostSupportsAcp"
    | "hostSupportsAgy"
  >,
): MobileComposeCreateSupport {
  const providerId = resolveWireProviderId(provider);
  if (host.config.enabled === false || !hostProviderEnabled(host.config, providerId)) {
    return "unsupported";
  }
  const getProbe = deps.getLatestProbe ?? latestProviderProbe;
  const probe: ProviderProbe | null = getProbe(userId, host.id, providerId);
  if (probe?.availability === "missing" || probe?.availability === "unsupported") {
    return "unsupported";
  }
  if (provider === "codex") {
    if (
      host.config.kind === "agent" &&
      Array.isArray(host.config.providers) &&
      !host.config.providers.includes("codex")
    ) {
      return "unsupported";
    }
    if (probe?.availability === "available" && hostStatus === "online") return "supported";
    if (host.config.kind === "local" && probe?.availability === "available") return "supported";
    return "unknown";
  }
  if (provider === "claude") {
    const getMode = deps.getUserClaudeResumeMode ?? getUserClaudeResumeMode;
    if (host.config.kind !== "local" || getMode(userId) === "pty-only") {
      return "unsupported";
    }
    if (probe?.availability === "available") return "supported";
    return "unknown";
  }
  const supportsAcp = (deps.hostSupportsAcp ?? hostSupportsAcp)(host);
  const supportsAgy = (deps.hostSupportsAgy ?? hostSupportsAgy)(host);
  const acpMode = supportsAcp && host.config.kind !== "agent";
  if (!acpMode && !supportsAgy) return "unsupported";
  if (hostStatus !== "online" && host.config.kind !== "local") return "unknown";
  if (probe?.availability === "available") return "supported";
  return "unknown";
}

function mapWorkspaceScopeError(
  error: WorkspaceScopeError,
): {
  readonly verificationState: MobileComposeWorkspaceVerificationState;
  readonly reason: MobileComposeWorkspaceReason;
} {
  switch (error.code) {
    case "host_offline":
    case "host_auth_required":
      return { verificationState: "host_offline", reason: "host_offline" };
    case "not_found":
      return { verificationState: "missing", reason: "missing_path" };
    case "path_mapping_missing":
    case "path_unverified":
      return { verificationState: "unverified", reason: "workspace_unverified" };
    case "permission_denied":
    case "path_outside_scope":
    case "platform_unknown":
    case "platform_unsupported":
    case "invalid_path":
      return { verificationState: "conflict", reason: "mapping_conflict" };
  }
}

export function checkWorkspaceScope(
  userId: string,
  host: HostRow,
  workspaceId: string,
  deps: Pick<ComposeTargetsDependencies, "verifyWorkspaceScope">,
):
  | { readonly ok: true; readonly scope: VerifiedWorkspaceScope }
  | {
      readonly ok: false;
      readonly verificationState: MobileComposeWorkspaceVerificationState;
      readonly reason: MobileComposeWorkspaceReason;
    } {
  const verify = deps.verifyWorkspaceScope ?? verifiedWorkspaceScope;
  try {
    return { ok: true, scope: verify(userId, host, workspaceId) };
  } catch (error) {
    if (error instanceof WorkspaceScopeError) {
      return { ok: false, ...mapWorkspaceScopeError(error) };
    }
    return { ok: false, verificationState: "unverified", reason: "workspace_unverified" };
  }
}

export function buildComposeTargets(
  auth: MobileAuthContext,
  authorizer: ComposeAuthorizer,
  deps: ComposeTargetsDependencies,
  signal: AbortSignal,
  requestId = "00000000-0000-4000-8000-000000000000",
): MobileComposeTargetsResult {
  const now = (deps.now ?? Date.now)();
  authorizer.assertAuthenticated(auth, signal);
  const access = authorizer.checkTargetsReadAccess(auth, now);
  if (access === "revoked") {
    throw new MobileProtocolError({
      code: "authorization_revoked",
      messageKey: "mobile.error.authorization_revoked",
      safeToRetrySameOperation: false,
    });
  }
  if (access !== "allowed") {
    throw new MobileProtocolError({
      code: "forbidden",
      messageKey: "mobile.error.compose_permission_denied",
      safeToRetrySameOperation: false,
    });
  }
  authorizer.assertNotAborted(signal);

  const readHosts = deps.listHosts ?? listHosts;
  const readWorkspaces = deps.listWorkspaces ?? listWorkspaces;
  const readProjects = deps.listProjects ?? listProjects;
  const getHostStatus = deps.getHostStatus ?? defaultComposeHostStatus;
  const getImageInput =
    deps.getImageInputSupported ??
    ((host, provider) => providerCapabilityDescriptor(host, provider).capabilities.imageInput === "supported");

  const enabledHosts = readHosts(auth.userId).filter(
    (host) => host.config.enabled !== false && isSafeOpaqueId(host.id),
  );
  const allWorkspaces = readWorkspaces(auth.userId).filter(
    (ws) => isSafeOpaqueId(ws.id) && isSafeOpaqueId(ws.hostId),
  );
  const projects = new Map(readProjects(auth.userId).map((p) => [p.id, p.name]));

  const wsIdsByHost = new Map<string, string[]>();
  const projIdsByHost = new Map<string, string[]>();
  for (const ws of allWorkspaces) {
    let wsList = wsIdsByHost.get(ws.hostId);
    if (!wsList) {
      wsList = [];
      wsIdsByHost.set(ws.hostId, wsList);
    }
    wsList.push(ws.id);
    if (ws.projectId) {
      let projList = projIdsByHost.get(ws.hostId);
      if (!projList) {
        projList = [];
        projIdsByHost.set(ws.hostId, projList);
      }
      projList.push(ws.projectId);
    }
  }

  let truncated = false;
  const authorizedHostRows = enabledHosts.filter((host) =>
    authorizer.allowsHostRead(
      auth,
      host.id,
      wsIdsByHost.get(host.id) ?? [],
      projIdsByHost.get(host.id) ?? [],
      now,
    ),
  );
  if (authorizedHostRows.length > MOBILE_COMPOSE_MAX_HOSTS) truncated = true;
  const hostRows = [...authorizedHostRows]
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, MOBILE_COMPOSE_MAX_HOSTS);
  const hostMap = new Map(hostRows.map((host) => [host.id, host]));

  const hosts: MobileComposeHostTarget[] = hostRows.map((host) => {
    const status = getHostStatus(auth.userId, host);
    const providers: MobileComposeProviderCapability[] = MOBILE_COMPOSE_PROVIDERS.map((id) => {
      const createSupport = evaluateComposeProviderSupport(auth.userId, host, id, status, deps);
      const imageInput =
        createSupport === "supported"
          ? getImageInput(host, resolveWireProviderId(id))
          : false;
      return Object.freeze({ id, createSupport, imageInput });
    });
    return Object.freeze({
      id: host.id,
      label: sanitizeComposeLabel(host.config.name, MAX_LABEL_LEN, "Host"),
      status,
      providers: Object.freeze(providers),
    });
  });

  authorizer.assertNotAborted(signal);

  const authorizedWorkspaces = allWorkspaces.filter((ws) => {
    if (!hostMap.has(ws.hostId)) return false;
    return authorizer.allowsWorkspaceRead(auth, ws.hostId, ws.id, ws.projectId, now);
  });
  if (authorizedWorkspaces.length > MOBILE_COMPOSE_MAX_WORKSPACES) truncated = true;
  const workspaces: MobileComposeWorkspaceTarget[] = [...authorizedWorkspaces]
    .sort((a, b) => a.hostId.localeCompare(b.hostId) || a.id.localeCompare(b.id))
    .slice(0, MOBILE_COMPOSE_MAX_WORKSPACES)
    .map((ws) => {
      const host = hostMap.get(ws.hostId)!;
      const scopeCheck = checkWorkspaceScope(auth.userId, host, ws.id, deps);
      const branchLabel = sanitizeBranchLabel(ws.branch);
      const label = sanitizeWorkspaceDisplayLabel(ws, projects.get(ws.projectId ?? ""));
      if (!scopeCheck.ok) {
        return Object.freeze({
          id: ws.id,
          hostId: ws.hostId,
          label,
          ...(branchLabel ? { branchLabel } : {}),
          verificationState: scopeCheck.verificationState,
          creatable: false,
          reason: scopeCheck.reason,
        });
      }
      return Object.freeze({
        id: ws.id,
        hostId: ws.hostId,
        label,
        ...(branchLabel ? { branchLabel } : {}),
        verificationState: "verified" as const,
        creatable: true,
      });
    });

  authorizer.assertNotAborted(signal);

  const modelService = deps.getModelChatService?.() ?? null;
  const modelReadScopes = modelService ? authorizer.activeScopes(auth, "models.read", now) : [];
  let assistants: MobileComposeAssistantTarget[] = [];
  if (modelService && modelReadScopes && modelReadScopes.length > 0) {
    const projected = modelService.listPublicProjection(auth.userId);
    const profiles = modelService.listAssistants(auth.userId);
    const endpointMap = new Map(projected.endpoints.map((ep) => [ep.id, ep]));
    const availabilityMap = new Map(projected.assistants.map((entry) => [entry.id, entry.available]));
    const filtered = profiles
      .filter((profile) => isSafeOpaqueId(profile.id))
      .filter((profile) =>
        authorizer.allowsModelRead(
          auth,
          profile.defaultEndpointId,
          profile.defaultModelId,
          now,
        ),
      )
      .sort((a, b) => a.id.localeCompare(b.id));
    if (filtered.length > MOBILE_COMPOSE_MAX_ASSISTANTS) truncated = true;
    assistants = filtered.slice(0, MOBILE_COMPOSE_MAX_ASSISTANTS).map((profile) => {
      const endpoint = profile.defaultEndpointId
        ? endpointMap.get(profile.defaultEndpointId)
        : undefined;
      const model =
        endpoint && profile.defaultModelId
          ? endpoint.models.find((entry) => entry.modelId === profile.defaultModelId)
          : undefined;
      const capability =
        model?.capabilities.toolCalling === "supported" ? "tool-capable" : "chat-only";
      const modelLabel =
        endpoint && profile.defaultModelId
          ? sanitizeComposeLabel(
              `${endpoint.displayName} / ${profile.defaultModelId}`,
              MAX_MODEL_LABEL_LEN,
              "Model",
            )
          : "Default model";
      const endpointId =
        profile.defaultEndpointId && isSafeOpaqueId(profile.defaultEndpointId)
          ? profile.defaultEndpointId
          : null;
      const modelId =
        profile.defaultModelId &&
        typeof profile.defaultModelId === "string" &&
        profile.defaultModelId.length > 0 &&
        profile.defaultModelId.length <= 200 &&
        !hasLoneSurrogate(profile.defaultModelId) &&
        !/[\p{C}\p{Zl}\p{Zp}]/u.test(profile.defaultModelId)
          ? profile.defaultModelId
          : null;
      return Object.freeze({
        id: profile.id,
        name: sanitizeComposeLabel(profile.displayName, MAX_LABEL_LEN, "Assistant"),
        capability,
        modelLabel,
        endpointId,
        modelId,
        available: availabilityMap.get(profile.id) === true,
      });
    });
  }

  authorizer.assertNotAborted(signal);
  return fitComposeTargetsBudget({ hosts, workspaces, assistants, truncated }, requestId);
}

export function composeTargetsEnvelopeBytes(
  result: MobileComposeTargetsResult,
  requestId: string,
): number {
  return Buffer.byteLength(
    JSON.stringify({
      v: 1,
      type: "response",
      replyTo: requestId,
      ok: true,
      result,
    }),
    "utf8",
  );
}

function fitComposeTargetsBudget(
  initial: MobileComposeTargetsResult,
  requestId: string,
): MobileComposeTargetsResult {
  if (composeTargetsEnvelopeBytes(initial, requestId) <= MOBILE_COMPOSE_MAX_CONTROL_BYTES) {
    return Object.freeze(initial);
  }
  let hosts = [...initial.hosts];
  let workspaces = [...initial.workspaces];
  let assistants = [...initial.assistants];
  let truncated = true;

  const current = (): MobileComposeTargetsResult =>
    Object.freeze({
      hosts: Object.freeze(hosts),
      workspaces: Object.freeze(workspaces),
      assistants: Object.freeze(assistants),
      truncated,
    });

  while (assistants.length > 0 && composeTargetsEnvelopeBytes(current(), requestId) > MOBILE_COMPOSE_MAX_CONTROL_BYTES) {
    assistants = assistants.slice(0, Math.floor(assistants.length / 2));
  }
  while (workspaces.length > 0 && composeTargetsEnvelopeBytes(current(), requestId) > MOBILE_COMPOSE_MAX_CONTROL_BYTES) {
    workspaces = workspaces.slice(0, Math.floor(workspaces.length / 2));
  }
  while (hosts.length > 0 && composeTargetsEnvelopeBytes(current(), requestId) > MOBILE_COMPOSE_MAX_CONTROL_BYTES) {
    hosts = hosts.slice(0, Math.floor(hosts.length / 2));
    const allowedHosts = new Set(hosts.map((host) => host.id));
    workspaces = workspaces.filter((ws) => allowedHosts.has(ws.hostId));
  }

  const finalResult = current();
  if (composeTargetsEnvelopeBytes(finalResult, requestId) > MOBILE_COMPOSE_MAX_CONTROL_BYTES) {
    throw new MobileProtocolError({
      code: "internal_error",
      messageKey: "mobile.error.compose_unavailable",
      safeToRetrySameOperation: false,
    });
  }
  return finalResult;
}
