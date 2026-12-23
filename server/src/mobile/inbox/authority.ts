import {
  listHosts,
  listProjects,
  listWorkspaces,
  type WorkspaceRow,
} from "../../db.js";
import { conversationIdentityKey, PROVIDER_IDS } from "../../contracts.js";
import {
  assertStructuredApprovalOwner,
  InputWriteError,
} from "../../codexInput.js";
import {
  pendingAcpPermissionsFor,
  respondAcpPermissionOption,
  AcpProviderError,
  type AcpPendingPermission,
} from "../../providers/acp.js";
import { pendingRequestsSnapshotFor, respondToRequest } from "../../hub.js";
import { classifyServerRequest } from "../../requestInventory.js";
import { discoverIndexedSessions } from "../../sessionIndex.js";
import { taskIdFor } from "../../taskProjection.js";
import {
  nativeUserInputResult,
  projectUserInputRequest,
  UserInputError,
  validateUserInputResponse,
  type UserInputField,
  type UserInputFieldAnswer,
} from "../../userInputRequests.js";
import type { PendingRequest } from "../../rpc/host-connection.js";
import type { MobileIdentityRepository } from "../identity/repository.js";
import type {
  MobileCapability,
  MobileGrantConstraints,
  MobileResourceRef,
} from "../identity/types.js";
import type { MobileAuthContext } from "../protocol/types.js";
import { gatewaySessionId } from "../protocol/sessionProjection.js";
import {
  projectInboxEntry,
  withInboxActions,
  type MobileInboxRawEntry,
  type ProjectedMobileInboxEntry,
} from "./projection.js";
import {
  MobileInboxAuthorityError,
  type MobileInboxAction,
  type MobileInboxAuthority,
  type MobileInboxDecisionInput,
  type MobileInboxRespondInput,
  type MobileInboxSnapshot,
  type MobileInboxWriteResult,
} from "./types.js";

const MAX_INBOX_ITEMS = 100;
const MAX_SNAPSHOT_BYTES = 48 * 1024;
const MAX_DISCOVERY_LIMIT = 1_000;
const MOBILE_PROVIDERS = new Set<string>(PROVIDER_IDS);
const DECISION_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
]);

export interface GatewayMobileInboxAuthorityOptions {
  readonly identityRepository: Pick<MobileIdentityRepository, "listActiveGrants">;
  readonly gatewayId: string;
  readonly now?: () => number;
  readonly listHosts?: typeof listHosts;
  readonly listWorkspaces?: typeof listWorkspaces;
  readonly listProjects?: typeof listProjects;
  readonly discoverIndexedSessions?: typeof discoverIndexedSessions;
  readonly pendingRequestsSnapshotFor?: typeof pendingRequestsSnapshotFor;
  readonly pendingAcpPermissionsFor?: typeof pendingAcpPermissionsFor;
  readonly respondToRequest?: typeof respondToRequest;
  readonly respondAcpPermissionOption?: typeof respondAcpPermissionOption;
  readonly assertStructuredApprovalOwner?: typeof assertStructuredApprovalOwner;
}

interface InternalSnapshot {
  readonly items: MobileInboxSnapshot["items"];
  readonly entries: readonly ProjectedMobileInboxEntry[];
  readonly authoritative: boolean;
}

interface RawPendingCandidate {
  readonly source: "codex" | "acp";
  readonly hostId: string;
  readonly hostName: string;
  readonly requestId: string;
  readonly method: string;
  readonly createdAt: number;
  readonly threadId: string | null;
  readonly online: boolean;
  readonly request?: PendingRequest;
  readonly permission?: AcpPendingPermission;
}

interface EffectiveInboxGrant {
  readonly capability: MobileCapability;
  readonly resource: MobileResourceRef;
  readonly constraints: MobileGrantConstraints;
}

export function createGatewayMobileInboxAuthority(
  options: GatewayMobileInboxAuthorityOptions,
): MobileInboxAuthority {
  return new GatewayMobileInboxAuthority(options);
}

class GatewayMobileInboxAuthority implements MobileInboxAuthority {
  private readonly identityRepository: Pick<
    MobileIdentityRepository,
    "listActiveGrants"
  >;
  private readonly gatewayId: string;
  private readonly now: () => number;
  private readonly readHosts: typeof listHosts;
  private readonly readWorkspaces: typeof listWorkspaces;
  private readonly readProjects: typeof listProjects;
  private readonly discover: typeof discoverIndexedSessions;
  private readonly readPendingSnapshot: typeof pendingRequestsSnapshotFor;
  private readonly readAcpPermissions: typeof pendingAcpPermissionsFor;
  private readonly dispatchCodex: typeof respondToRequest;
  private readonly dispatchAcp: typeof respondAcpPermissionOption;
  private readonly assertApprovalOwner: typeof assertStructuredApprovalOwner;

  constructor(options: GatewayMobileInboxAuthorityOptions) {
    this.identityRepository = options.identityRepository;
    this.gatewayId = options.gatewayId;
    this.now = options.now ?? Date.now;
    this.readHosts = options.listHosts ?? listHosts;
    this.readWorkspaces = options.listWorkspaces ?? listWorkspaces;
    this.readProjects = options.listProjects ?? listProjects;
    this.discover = options.discoverIndexedSessions ?? discoverIndexedSessions;
    this.readPendingSnapshot = options.pendingRequestsSnapshotFor ?? pendingRequestsSnapshotFor;
    this.readAcpPermissions = options.pendingAcpPermissionsFor ?? pendingAcpPermissionsFor;
    this.dispatchCodex = options.respondToRequest ?? respondToRequest;
    this.dispatchAcp =
      options.respondAcpPermissionOption ?? respondAcpPermissionOption;
    this.assertApprovalOwner =
      options.assertStructuredApprovalOwner ?? assertStructuredApprovalOwner;
  }

  async readSnapshot(
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileInboxSnapshot> {
    const snapshot = await this.readInternal(auth, signal);
    return Object.freeze({
      items: snapshot.items,
      authoritative: snapshot.authoritative,
    });
  }

  async decide(
    input: MobileInboxDecisionInput,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileInboxWriteResult> {
    const snapshot = await this.safeInternalSnapshot(auth, signal);
    const projected = this.findProjected(snapshot, input.itemId);
    this.assertWritable(projected, input.expectedRevision, input.decision);
    signal.throwIfAborted();
    const entry = projected.entry;
    if (entry.source === "acp") {
      if (input.decision !== "select" || typeof input.optionId !== "string") {
        throw new MobileInboxAuthorityError("invalid_params");
      }
      const pending = this.readAcpPermissions(auth.userId, entry.hostId).find(
        (candidate) =>
          candidate.requestId === entry.requestId &&
          candidate.canonicalSessionId === entry.threadId,
      );
      if (!pending) throw new MobileInboxAuthorityError("conflict");
      try {
        const outcome = await this.dispatchAcp(
          auth.userId,
          entry.hostId,
          entry.requestId,
          input.optionId,
          entry.threadId ?? undefined,
        );
        if (outcome === "ok") return accepted(projected.item.id);
        if (outcome === "outcome_unknown") {
          return Object.freeze({
            kind: "outcome_unknown",
            itemId: projected.item.id,
          });
        }
        throw new MobileInboxAuthorityError("conflict");
      } catch (error) {
        if (error instanceof MobileInboxAuthorityError) throw error;
        if (error instanceof AcpProviderError) {
          throw new MobileInboxAuthorityError("conflict");
        }
        throw error;
      }
    }

    if (input.decision === "select") {
      throw new MobileInboxAuthorityError("unsupported");
    }
    const fresh = this.readPendingSnapshot(auth.userId, entry.hostId);
    if (!fresh.connected || fresh.hostStatus !== "online") {
      throw new MobileInboxAuthorityError("host_offline");
    }
    const request = fresh.requests.find(
      (candidate) =>
        candidate.id === entry.requestId &&
        candidate.method === entry.method &&
        requestThreadId(candidate.params) === entry.threadId,
    );
    if (!request || !DECISION_METHODS.has(request.method) || entry.threadId === null) {
      throw new MobileInboxAuthorityError("conflict");
    }
    try {
      this.assertApprovalOwner({ id: entry.hostId, userId: auth.userId }, entry.threadId);
    } catch (error) {
      if (error instanceof InputWriteError) {
        throw new MobileInboxAuthorityError(
          error.code === "operation_outcome_unknown" ? "host_offline" : "conflict",
        );
      }
      throw error;
    }
    const outcome = this.dispatchCodex(
      auth.userId,
      entry.hostId,
      entry.requestId,
      { decision: input.decision === "approve" ? "accept" : "decline" },
      entry.threadId,
    );
    return codexOutcome(outcome, projected.item.id);
  }

  async respond(
    input: MobileInboxRespondInput,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileInboxWriteResult> {
    const snapshot = await this.safeInternalSnapshot(auth, signal);
    const projected = this.findProjected(snapshot, input.itemId);
    this.assertWritable(projected, input.expectedRevision, "respond");
    signal.throwIfAborted();
    const entry = projected.entry;
    if (entry.source !== "codex" || entry.threadId === null) {
      throw new MobileInboxAuthorityError("unsupported");
    }
    const fresh = this.readPendingSnapshot(auth.userId, entry.hostId);
    if (!fresh.connected || fresh.hostStatus !== "online") {
      throw new MobileInboxAuthorityError("host_offline");
    }
    const pending = fresh.requests.find(
      (candidate) =>
        candidate.id === entry.requestId &&
        candidate.method === entry.method &&
        requestThreadId(candidate.params) === entry.threadId,
    );
    if (!pending) throw new MobileInboxAuthorityError("conflict");
    const current = projectUserInputRequest(pending, entry.threadId);
    if (!current || !current.supported) {
      throw new MobileInboxAuthorityError("unsupported");
    }
    const answers = buildUserInputAnswers(current.fields, input.values);
    let native: unknown;
    try {
      const response = validateUserInputResponse(
        current,
        { decision: "submit", answers },
        this.now(),
      );
      native = nativeUserInputResult(current, response);
    } catch (error) {
      if (error instanceof UserInputError) {
        throw new MobileInboxAuthorityError(
          error.code === "stale" ? "conflict" : "invalid_params",
        );
      }
      throw error;
    }
    const outcome = this.dispatchCodex(
      auth.userId,
      entry.hostId,
      entry.requestId,
      native,
      entry.threadId,
    );
    return codexOutcome(outcome, projected.item.id);
  }

  private async safeInternalSnapshot(
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<InternalSnapshot> {
    try {
      return await this.readInternal(auth, signal);
    } catch (error) {
      if (error instanceof MobileInboxAuthorityError) throw error;
      throw new MobileInboxAuthorityError("conflict");
    }
  }

  private async readInternal(
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<InternalSnapshot> {
    signal.throwIfAborted();
    const now = this.now();
    const negotiatedGrants = new Set(auth.grants);
    const grants: EffectiveInboxGrant[] = auth.grantScopes
      ? auth.grantScopes
          .filter((scope) => negotiatedGrants.has(scope.capability))
          .map((scope) => ({
            capability: scope.capability,
            resource: scope.resource,
            constraints: scope.constraints,
          }))
      : this.identityRepository
          .listActiveGrants(auth.deviceId, auth.userId)
          .filter(
            (grant) =>
              grant.userId === auth.userId &&
              grant.deviceId === auth.deviceId &&
              grant.revokedAt === null &&
              negotiatedGrants.has(grant.capability),
          )
          .map((grant) => ({
            capability: grant.capability,
            resource: grant.resource,
            constraints: grant.constraints,
          }));
    const hosts = this.readHosts(auth.userId).filter(
      (host) => host.userId === auth.userId && host.config.enabled !== false,
    );
    const hostIds = new Set(hosts.map((host) => host.id));
    const workspaces = this.readWorkspaces(auth.userId).filter(
      (workspace) => workspace.userId === auth.userId && hostIds.has(workspace.hostId),
    );
    const projectNames = new Map(
      this.readProjects(auth.userId).map((project) => [project.id, project.name]),
    );
    let authoritative = true;
    const candidates: RawPendingCandidate[] = [];

    for (const host of hosts) {
      let pending;
      try {
        pending = this.readPendingSnapshot(auth.userId, host.id);
      } catch {
        authoritative = false;
        pending = { requests: [], connected: false, hostStatus: "unknown" as const };
      }
      let acp: AcpPendingPermission[] = [];
      try {
        acp = this.readAcpPermissions(auth.userId, host.id);
      } catch {
        authoritative = false;
        acp = [];
      }
      const online =
        acp.length > 0 || (pending.connected && pending.hostStatus === "online");
      if (!online) authoritative = false;
      for (const permission of acp) {
        candidates.push({
          source: "acp",
          hostId: host.id,
          hostName: host.config.name,
          requestId: permission.requestId,
          method: "session/request_permission",
          createdAt: permission.at,
          threadId: permission.canonicalSessionId,
          online,
          permission,
        });
      }
      for (const request of pending.requests) {
        const threadId = requestThreadId(request.params);
        const approval = classifyServerRequest(request.method) === "approval";
        const userInput =
          threadId !== null &&
          (request.method === "item/tool/requestUserInput" ||
            request.method === "mcpServer/elicitation/request");
        if (!approval && !userInput) continue;
        candidates.push({
          source: "codex",
          hostId: host.id,
          hostName: host.config.name,
          requestId: request.id,
          method: request.method,
          createdAt: request.at,
          threadId,
          online,
          request,
        });
      }
    }

    let discoveredSessions: Awaited<
      ReturnType<typeof discoverIndexedSessions>
    >["sessions"] = [];
    if (candidates.length > 0) {
      try {
        const discovery = await abortable(
          this.discover(auth.userId, {
            providers: [...PROVIDER_IDS],
            hosts,
            workspaces,
            query: "",
            archiveFilter: "0",
            statusFilter: "",
            projectFilter: "",
            ephemeralFilter: "exclude",
            limit: MAX_DISCOVERY_LIMIT,
            signal,
          }),
          signal,
        );
        if (discovery.warnings.length > 0) authoritative = false;
        discoveredSessions = discovery.sessions;
      } catch (error) {
        if (signal.aborted) throw error;
        authoritative = false;
      }
    }

    const workspaceById = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
    const projectedEntries: ProjectedMobileInboxEntry[] = [];
    for (const candidate of candidates) {
      signal.throwIfAborted();
      const session =
        candidate.threadId === null
          ? undefined
          : discoveredSessions.find(
              (value) =>
                value.hostId === candidate.hostId &&
                matchesThread(value.provider, value.nativeId, candidate.threadId!),
            );
      if (!session) authoritative = false;
      const provider =
        session && MOBILE_PROVIDERS.has(session.provider) ? session.provider : null;
      if (session && !provider) authoritative = false;
      const sessionId =
        session && provider && isMobileWireProvider(provider)
          ? gatewaySessionId(session.hostId, provider, session.nativeId)
          : null;
      const conversationResourceIds =
        session && provider && isMobileWireProvider(provider)
          ? Object.freeze([
              gatewaySessionId(session.hostId, provider, session.nativeId),
              conversationIdentityKey({
                providerId: provider,
                hostId: session.hostId,
                nativeId: session.nativeId,
              }),
            ])
          : Object.freeze([]);
      const taskResourceIds =
        candidate.source === "codex" && candidate.threadId && candidate.request
          ? Object.freeze(pendingTaskResources(candidate.hostId, candidate.threadId, candidate.request))
          : Object.freeze([]);
      const workspace = session?.workspaceId
        ? workspaceById.get(session.workspaceId)
        : undefined;
      const entry: MobileInboxRawEntry =
        candidate.source === "acp"
          ? {
              source: "acp",
              hostId: candidate.hostId,
              hostName: candidate.hostName,
              requestId: candidate.requestId,
              method: candidate.method,
              createdAt: candidate.createdAt,
              threadId: candidate.threadId,
              sessionId,
              conversationResourceIds,
              taskResourceIds,
              workspaceLabel: workspaceLabel(workspace, projectNames),
              online: candidate.online,
              permission: candidate.permission!,
            }
          : {
              source: "codex",
              hostId: candidate.hostId,
              hostName: candidate.hostName,
              requestId: candidate.requestId,
              method: candidate.method,
              createdAt: candidate.createdAt,
              threadId: candidate.threadId,
              sessionId,
              conversationResourceIds,
              taskResourceIds,
              workspaceLabel: workspaceLabel(workspace, projectNames),
              online: candidate.online,
              request: candidate.request!,
            };
      const projected = projectInboxEntry(entry, now);
      if (!projected) {
        authoritative = false;
        continue;
      }
      if (!canReadInboxItem(grants, projected, this.gatewayId, now)) continue;
      const actions = allowedActionsFor(grants, projected, now);
      const item = withInboxActions(projected, actions);
      projectedEntries.push(Object.freeze({ ...projected, item }));
    }

    projectedEntries.sort(
      (left, right) =>
        right.item.createdAt - left.item.createdAt ||
        left.item.id.localeCompare(right.item.id),
    );
    const limited = projectedEntries.slice(0, MAX_INBOX_ITEMS);
    while (
      limited.length > 0 &&
      jsonBytes({ items: limited.map((entry) => entry.item), authoritative: false }) >
        MAX_SNAPSHOT_BYTES
    ) {
      limited.pop();
    }
    const complete = limited.length === projectedEntries.length;
    return Object.freeze({
      items: Object.freeze(limited.map((entry) => entry.item)),
      entries: Object.freeze(limited),
      authoritative: authoritative && complete,
    });
  }

  private findProjected(
    snapshot: InternalSnapshot,
    itemId: string,
  ): ProjectedMobileInboxEntry {
    const projected = snapshot.entries.find((entry) => entry.item.id === itemId);
    if (!projected) throw new MobileInboxAuthorityError("not_found");
    return projected;
  }

  private assertWritable(
    projected: ProjectedMobileInboxEntry,
    expectedRevision: number,
    action: MobileInboxAction,
  ): void {
    if (projected.item.revision !== expectedRevision) {
      throw new MobileInboxAuthorityError("conflict");
    }
    if (projected.item.status !== "open") {
      throw new MobileInboxAuthorityError("conflict");
    }
    if (!projected.item.allowedActions.includes(action)) {
      throw new MobileInboxAuthorityError("forbidden");
    }
  }
}

function accepted(itemId: string): MobileInboxWriteResult {
  return Object.freeze({ kind: "accepted", itemId });
}

function codexOutcome(
  outcome: "accepted" | "stale" | "outcome_unknown",
  itemId: string,
): MobileInboxWriteResult {
  if (outcome === "accepted") return accepted(itemId);
  if (outcome === "outcome_unknown") {
    return Object.freeze({ kind: "outcome_unknown", itemId });
  }
  throw new MobileInboxAuthorityError("conflict");
}

function buildUserInputAnswers(
  fields: readonly UserInputField[],
  values: Readonly<Record<string, unknown>>,
): Record<string, UserInputFieldAnswer> {
  if (!values || typeof values !== "object" || Array.isArray(values)) {
    throw new MobileInboxAuthorityError("invalid_params");
  }
  const byId = new Map(fields.map((field) => [field.id, field]));
  for (const key of Object.keys(values)) {
    if (!byId.has(key)) throw new MobileInboxAuthorityError("invalid_params");
  }
  const answers: Record<string, UserInputFieldAnswer> = {};
  for (const [id, value] of Object.entries(values)) {
    const field = byId.get(id)!;
    if (field.kind === "confirm") {
      if (typeof value !== "boolean") {
        throw new MobileInboxAuthorityError("invalid_params");
      }
      answers[id] = { confirmed: value };
    } else if (field.kind === "select") {
      if (typeof value !== "string") {
        throw new MobileInboxAuthorityError("invalid_params");
      }
      answers[id] = { selectedIds: [value] };
    } else if (field.kind === "multiselect") {
      if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
        throw new MobileInboxAuthorityError("invalid_params");
      }
      if (new Set(value).size !== value.length) {
        throw new MobileInboxAuthorityError("invalid_params");
      }
      if (field.required && value.length === 0) {
        throw new MobileInboxAuthorityError("invalid_params");
      }
      answers[id] = { selectedIds: [...value] };
    } else {
      if (
        typeof value !== "string" ||
        (field.required && value.trim().length === 0) ||
        (field.text?.multiline === true
          ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)
          : /[\u0000-\u001f\u007f]/.test(value))
      ) {
        throw new MobileInboxAuthorityError("invalid_params");
      }
      answers[id] = { text: value };
    }
  }
  return answers;
}

function canReadInboxItem(
  grants: readonly EffectiveInboxGrant[],
  projected: ProjectedMobileInboxEntry,
  gatewayId: string,
  now: number,
): boolean {
  if (
    grants.some((grant) =>
      grantAllows(grant, "approvals.read", { kind: "gateway", id: gatewayId }, now),
    )
  ) {
    return true;
  }
  return inboxResourcesFor(projected).some((resource) =>
    grants.some((grant) => grantAllows(grant, "approvals.read", resource, now)),
  );
}

function allowedActionsFor(
  grants: readonly EffectiveInboxGrant[],
  projected: ProjectedMobileInboxEntry,
  now: number,
): readonly MobileInboxAction[] {
  if (
    !projected.entry.online ||
    projected.item.status !== "open"
  ) {
    return Object.freeze([]);
  }
  const resources = inboxResourcesFor(projected);
  const approval = resources.some((resource) =>
    grants.some((grant) =>
      grantAllows(grant, "approvals.decide", resource, now, true),
    ),
  );
  const userInput = resources.some((resource) =>
    grants.some((grant) =>
      grantAllows(grant, "user_input.respond", resource, now, true),
    ),
  );
  return Object.freeze(
    projected.supportedActions.filter((action) =>
      action === "respond" ? userInput : approval,
    ),
  );
}

function inboxResourcesFor(projected: ProjectedMobileInboxEntry): MobileResourceRef[] {
  return [
    ...projected.entry.conversationResourceIds.map((id) => ({
      kind: "conversation" as const,
      id,
    })),
    ...projected.entry.taskResourceIds.map((id) => ({ kind: "task" as const, id })),
  ];
}

function pendingTaskResources(
  hostId: string,
  threadId: string,
  request: PendingRequest,
): string[] {
  const turnId = request.params.turnId;
  if (
    typeof turnId !== "string" ||
    turnId.length === 0 ||
    turnId.length > 500 ||
    /[\u0000-\u001f\u007f]/.test(turnId)
  ) {
    return [];
  }
  try {
    return [taskIdFor("turn", [hostId, threadId, turnId])];
  } catch {
    return [];
  }
}

function grantAllows(
  grant: EffectiveInboxGrant,
  capability: MobileCapability,
  resource: MobileResourceRef,
  now: number,
  write = false,
): boolean {
  return (
    grant.capability === capability &&
    grant.resource.kind === resource.kind &&
    grant.resource.id === resource.id &&
    (grant.constraints.expiresAt === undefined || grant.constraints.expiresAt > now) &&
    (!write || grant.constraints.readOnly !== true)
  );
}

function requestThreadId(params: unknown): string | null {
  if (!params || typeof params !== "object" || Array.isArray(params)) return null;
  const record = params as Record<string, unknown>;
  const thread = record.thread;
  const candidate =
    record.threadId ??
    (thread && typeof thread === "object" && !Array.isArray(thread)
      ? (thread as Record<string, unknown>).id
      : undefined) ??
    record.sessionId ??
    record.conversationId;
  return typeof candidate === "string" &&
    candidate.length > 0 &&
    candidate.length <= 512 &&
    !/[\u0000-\u001f\u007f]/.test(candidate)
    ? candidate
    : null;
}

function matchesThread(provider: string, nativeId: string, threadId: string): boolean {
  if (threadId === nativeId) return true;
  if (provider === "claude-code") return threadId === `claude:${nativeId}`;
  if (provider === "agy") return threadId === `agy:${nativeId}`;
  return false;
}

function isMobileWireProvider(
  provider: string,
): provider is "codex" | "claude-code" | "agy" {
  return provider === "codex" || provider === "claude-code" || provider === "agy";
}

function workspaceLabel(
  workspace: WorkspaceRow | undefined,
  projectNames: ReadonlyMap<string, string>,
): string {
  if (!workspace) return "Workspace";
  const project = workspace.projectId ? projectNames.get(workspace.projectId) : undefined;
  if (project?.trim()) return project;
  const branch = workspace.branch?.replace(/^refs\/heads\//, "").trim();
  if (branch) return branch;
  const segments = workspace.cwd.split(/[\\/]/).filter(Boolean);
  return segments.at(-1) ?? "Workspace";
}

async function abortable<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}
