import crypto from "node:crypto";
import {
  describeDelegationAcceptanceProfile,
  DELEGATION_ACCEPTANCE_PROFILE_REGISTRY,
  DELEGATION_PERMISSIONS,
  MAX_DELEGATION_TASK_PROMPT_LENGTH,
  MAX_DELEGATION_ACCEPTANCE_PROFILES,
  PROVIDER_IDS,
  type DelegationExecution,
  type DelegationAcceptanceProfileId,
  type DelegationPermission,
  type DelegationPlan,
  type ProviderId,
} from "./contracts.js";
import {
  getDelegationRun,
  getHost,
  insertDelegation,
  listAgents,
  listDelegations,
  type DelegationRow,
} from "./db.js";
import {
  MAX_DELEGATION_DEPENDENCIES,
  validateDelegationDependencies,
} from "./delegationQueue.js";
import { disabledHostPayload, isHostDisabled } from "./hostDisabled.js";
import { verifiedWorkspaceScope, WorkspaceScopeError } from "./hostPathScope.js";
import { providerCapabilityDescriptor } from "./providers.js";
import { publicDelegationExecution } from "./delegationExecutor.js";

/**
 * One validated path for a persisted delegation plan. Browser and internal CLI
 * entry points both call this service so their target and permission checks
 * cannot drift.
 */
export class DelegationPlanError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "DelegationPlanError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function delegationPlanErrorPayload(error: DelegationPlanError): Record<string, unknown> {
  return { ...(error.details ?? {}), error: error.message, code: error.code };
}

export interface DelegationPlanCreationInput {
  userId: string;
  sourceAgentId: string;
  sourceHostId?: string | null;
  sourceSessionId?: string | null;
  /** Internal batch creation only; browser and CLI cannot choose plan IDs. */
  delegationId?: string;
  body: Record<string, unknown>;
}

/** Public plan projection shared by the browser and internal entry points. */
export function publicDelegation(
  delegation: DelegationRow,
  run = getDelegationRun(delegation.userId, delegation.id),
): DelegationPlan & { execution: DelegationExecution | null } {
  return {
    id: delegation.id,
    sourceAgentId: delegation.sourceAgentId,
    sourceAgentName: delegation.sourceAgentName,
    sourceHostId: delegation.sourceHostId,
    sourceSessionId: delegation.sourceSessionId,
    targetProviderId: delegation.targetProviderId,
    targetHostId: delegation.targetHostId,
    targetWorkspaceId: delegation.targetWorkspaceId,
    targetWorkspaceRoot: delegation.targetWorkspaceRoot,
    taskPrompt: delegation.taskPrompt,
    permission: delegation.permission,
    acceptanceProfiles: delegation.acceptanceProfileIds.map((profileId) =>
      describeDelegationAcceptanceProfile(String(profileId)),
    ),
    acceptanceCommands: delegation.acceptanceCommands,
    acceptanceExecution: "blocked",
    dependsOn: delegation.dependsOn,
    status: delegation.status,
    timeoutSeconds: delegation.timeoutSeconds,
    expiresAt: delegation.expiresAt,
    canceledAt: delegation.canceledAt,
    createdAt: delegation.createdAt,
    updatedAt: delegation.updatedAt,
    executionMode: delegation.executionMode,
    worktreeCreation: delegation.worktreeCreation,
    execution: run ? publicDelegationExecution(run) : null,
  };
}

function optionalId(value: unknown, maximum: number): string | null {
  const id = String(value ?? "").trim();
  return id.length > 0 && id.length <= maximum && !/[\u0000-\u001f]/.test(id) ? id : null;
}

function fail(status: number, code: string, message: string, details?: Record<string, unknown>): never {
  throw new DelegationPlanError(status, code, message, details);
}

export function createDelegationPlan(input: DelegationPlanCreationInput): DelegationRow {
  const userId = input.userId;
  const body = input.body;
  const forcedId =
    input.delegationId === undefined ? null : optionalId(input.delegationId, 100);
  if (
    input.delegationId !== undefined &&
    (!forcedId ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        forcedId,
      ))
  ) {
    fail(400, "validation_failed", "delegationId must be a UUID");
  }
  if (forcedId && listDelegations(userId).some((plan) => plan.id === forcedId)) {
    fail(409, "conflict", "delegation ID already exists");
  }

  const sourceAgentId = optionalId(input.sourceAgentId, 100);
  if (!sourceAgentId) {
    fail(400, "validation_failed", "sourceAgentId is invalid");
  }
  const sourceAgent = listAgents(userId).find((agent) => agent.id === sourceAgentId);
  if (!sourceAgent) {
    fail(404, "not_found", "source agent not found");
  }
  const sourceHostId = optionalId(input.sourceHostId, 100);
  const sourceSessionId = optionalId(input.sourceSessionId, 512);
  if (sourceSessionId && !sourceHostId) {
    fail(400, "validation_failed", "sourceHostId is required with sourceSessionId");
  }
  if (sourceHostId && !getHost(userId, sourceHostId)) {
    fail(404, "not_found", "source Host not found");
  }

  const target = (body.target ?? {}) as Record<string, unknown>;
  const targetProviderId = String(target.providerId ?? "");
  if (!PROVIDER_IDS.includes(targetProviderId as ProviderId)) {
    fail(400, "validation_failed", "target provider is invalid");
  }
  const targetHostId = optionalId(target.hostId, 500);
  const targetWorkspaceId = optionalId(target.workspaceId, 500);
  if (!targetHostId || !targetWorkspaceId) {
    fail(400, "validation_failed", "target hostId and workspaceId are required");
  }
  const host = getHost(userId, targetHostId);
  if (!host) {
    fail(404, "not_found", "target host not found");
  }
  if (isHostDisabled(host.config)) {
    fail(409, "conflict", disabledHostPayload().error, { kind: disabledHostPayload().kind });
  }
  const providerDescriptor = providerCapabilityDescriptor(host, targetProviderId as ProviderId);
  if (providerDescriptor.availability !== "available") {
    fail(409, "provider_not_supported", `target Host does not advertise ${targetProviderId}`, {
      hostId: host.id,
      providerId: targetProviderId,
    });
  }

  let workspaceRoot: string;
  try {
    workspaceRoot = verifiedWorkspaceScope(userId, host, targetWorkspaceId).root;
  } catch (error) {
    if (error instanceof WorkspaceScopeError) {
      fail(error.status, error.code, error.message);
    }
    throw error;
  }

  const permission = String(body.permission ?? "");
  if (!DELEGATION_PERMISSIONS.includes(permission as DelegationPermission)) {
    fail(400, "validation_failed", "permission must be readonly, workspace or full");
  }

  // Task text is review metadata. Runtime start still requires its own
  // explicit taskPrompt, so a saved plan never becomes implicit execution.
  if (body.taskPrompt !== undefined && typeof body.taskPrompt !== "string") {
    fail(400, "validation_failed", "taskPrompt must be a string");
  }
  const taskPrompt = typeof body.taskPrompt === "string" ? body.taskPrompt.trim() : "";
  if (taskPrompt.length > MAX_DELEGATION_TASK_PROMPT_LENGTH) {
    fail(
      400,
      "validation_failed",
      `taskPrompt must be at most ${MAX_DELEGATION_TASK_PROMPT_LENGTH} characters`,
    );
  }

  const rawProfiles = body.acceptanceProfiles;
  if (
    rawProfiles !== undefined &&
    (!Array.isArray(rawProfiles) || rawProfiles.length > MAX_DELEGATION_ACCEPTANCE_PROFILES)
  ) {
    fail(
      400,
      "validation_failed",
      `acceptanceProfiles must be an array of at most ${MAX_DELEGATION_ACCEPTANCE_PROFILES} profile IDs`,
    );
  }
  const acceptanceProfiles: DelegationAcceptanceProfileId[] = [];
  for (const entry of rawProfiles ?? []) {
    if (typeof entry !== "string") {
      fail(400, "validation_failed", "acceptanceProfiles contains a non-string profile ID");
    }
    const profileId = entry.trim();
    if (!DELEGATION_ACCEPTANCE_PROFILE_REGISTRY.some((profile) => profile.id === profileId)) {
      fail(400, "validation_failed", "acceptanceProfiles contains an unknown profile ID");
    }
    if (acceptanceProfiles.includes(profileId as DelegationAcceptanceProfileId)) {
      fail(400, "validation_failed", "acceptanceProfiles contains a duplicate profile ID");
    }
    acceptanceProfiles.push(profileId as DelegationAcceptanceProfileId);
  }

  // Legacy free-form commands stay preview metadata; omitting them now means
  // "no command request". Supplying an empty array still fails validation so
  // existing clients cannot silently send an empty acceptance request.
  const acceptanceCommands: string[] = [];
  if (body.acceptanceCommands !== undefined) {
    const rawCommands = body.acceptanceCommands;
    if (!Array.isArray(rawCommands) || rawCommands.length === 0 || rawCommands.length > 8) {
      fail(400, "validation_failed", "acceptanceCommands must contain 1-8 commands");
    }
    acceptanceCommands.push(...rawCommands.map((entry) => String(entry).trim()));
    if (acceptanceCommands.some((entry) => !entry || entry.length > 500 || entry.includes("\0"))) {
      fail(400, "validation_failed", "acceptanceCommands contains an invalid command");
    }
  }

  const timeoutSeconds = body.timeoutSeconds === undefined ? 3600 : Number(body.timeoutSeconds);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 86_400) {
    fail(400, "validation_failed", "timeoutSeconds must be an integer between 1 and 86400");
  }

  const rawDependsOn = body.dependsOn;
  if (
    rawDependsOn !== undefined &&
    (!Array.isArray(rawDependsOn) || rawDependsOn.length > MAX_DELEGATION_DEPENDENCIES)
  ) {
    fail(
      400,
      "validation_failed",
      `dependsOn must be an array of at most ${MAX_DELEGATION_DEPENDENCIES} delegation IDs`,
    );
  }
  const requestedDependencies: string[] = [];
  for (const entry of rawDependsOn ?? []) {
    const dependencyId = optionalId(entry, 100);
    if (!dependencyId) {
      fail(400, "validation_failed", "dependsOn contains an invalid delegation ID");
    }
    requestedDependencies.push(dependencyId);
  }

  const delegationId = forcedId ?? crypto.randomUUID();
  const dependencyValidation = validateDelegationDependencies(
    delegationId,
    requestedDependencies,
    listDelegations(userId),
  );
  if (dependencyValidation.error) {
    const { code, message } = dependencyValidation.error;
    if (code === "dependency_not_found") fail(404, "not_found", message);
    if (code === "dependency_cycle") fail(409, "dependency_cycle", message);
    fail(400, "validation_failed", message);
  }

  const now = Date.now();
  return insertDelegation({
    id: delegationId,
    userId,
    sourceAgentId: sourceAgent.id,
    sourceAgentName: sourceAgent.name,
    sourceHostId,
    sourceSessionId,
    targetProviderId: targetProviderId as ProviderId,
    targetHostId: host.id,
    targetWorkspaceId,
    targetWorkspaceRoot: workspaceRoot,
    taskPrompt,
    permission: permission as DelegationPermission,
    acceptanceProfileIds: acceptanceProfiles,
    acceptanceCommands,
    dependsOn: dependencyValidation.dependsOn,
    status: "planned",
    timeoutSeconds,
    expiresAt: now + timeoutSeconds * 1000,
    canceledAt: null,
    executionMode: "preview_only",
    worktreeCreation: false,
  });
}
