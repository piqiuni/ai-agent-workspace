import crypto from "node:crypto";
import type { ProtocolError } from "@sovrel/mobile-contracts";
import { openAgyConversation } from "../../agy.js";
import { registerManagedCodexInput } from "../../codexInput.js";
import {
  getHost,
  getUserClaudeResumeMode,
  getWorkspace,
  type HostRow,
} from "../../db.js";
import { connectionFor } from "../../hub.js";
import type { ModelChatService } from "../../modelGateway/chat/service.js";
import { createAcpSession, hostSupportsAcp } from "../../providers/acp.js";
import { hostSupportsAgy } from "../../agy.js";
import { createLocalClaudeSession } from "../../providers/claude/localResume.js";
import { startLocalEphemeralCodexThread } from "../../providers/codex/ephemeralTurn.js";
import { latestProviderProbe } from "../../provider-probe.js";
import { invalidateSessionIndexSnapshots } from "../../sessionIndex.js";
import { mapThread } from "../../sessions.js";
import { rememberSummary } from "../../sessions/cache.js";
import {
  executeSessionMessageInput,
  type SessionInputExecutionResult,
  type SessionMessageInput,
} from "../composer/sessionInputApplication.js";
import { gatewaySessionId } from "../protocol/sessionProjection.js";
import { MobileProtocolError } from "../protocol/errors.js";
import type {
  MobileOperationCallContext,
  MobileOperationHandlerResult,
} from "../protocol/types.js";
import type { ComposeAuthorizer } from "./authorization.js";
import {
  checkWorkspaceScope,
  defaultComposeHostStatus,
  evaluateComposeProviderSupport,
  resolveWireProviderId,
  type ComposeTargetsDependencies,
} from "./targetsModel.js";
import type {
  MobileComposeCreateAssistantInput,
  MobileComposeCreateCliInput,
  MobileComposeCreateInput,
  MobileComposeHostStatus,
} from "./types.js";

export interface ComposeSessionCreateDependencies {
  readonly getHost?: typeof getHost;
  readonly getWorkspace?: typeof getWorkspace;
  readonly getUserClaudeResumeMode?: typeof getUserClaudeResumeMode;
  readonly verifyWorkspaceScope?: ComposeTargetsDependencies["verifyWorkspaceScope"];
  readonly getLatestProbe?: typeof latestProviderProbe;
  readonly getHostStatus?: (userId: string, host: HostRow) => MobileComposeHostStatus;
  readonly hostSupportsAcp?: typeof hostSupportsAcp;
  readonly hostSupportsAgy?: typeof hostSupportsAgy;
  readonly getModelChatService?: () => ModelChatService | null;
  readonly startCodexSession?: (input: {
    readonly userId: string;
    readonly host: HostRow;
    readonly params: Record<string, unknown>;
  }) => Promise<{ readonly thread: unknown; readonly nativeId: string }>;
  readonly createClaudeSession?: (input: {
    readonly userId: string;
    readonly host: HostRow;
    readonly cwd: string;
    readonly model: string | null;
    readonly initialPrompt: string | null;
  }) => Promise<{ readonly sessionId: string; readonly nativeId: string }>;
  readonly createAcpSession?: (input: {
    readonly userId: string;
    readonly host: HostRow;
    readonly cwd: string;
  }) => Promise<{ readonly canonicalId: string; readonly acpSessionId: string }>;
  readonly openAgyConversation?: (input: {
    readonly userId: string;
    readonly host: HostRow;
    readonly conversationId: string;
    readonly cwd: string;
  }) => Promise<void>;
  readonly registerManagedCodexInput?: typeof registerManagedCodexInput;
  readonly rememberSummary?: typeof rememberSummary;
  readonly invalidateSessionIndexSnapshots?: typeof invalidateSessionIndexSnapshots;
  readonly executeMessage?: (
    input: SessionMessageInput,
  ) => Promise<SessionInputExecutionResult>;
  readonly randomUUID?: () => string;
  readonly now?: () => number;
}

export class ComposeSessionCreateService {
  private readonly authorizer: ComposeAuthorizer;
  private readonly deps: ComposeSessionCreateDependencies;

  constructor(
    authorizer: ComposeAuthorizer,
    deps: ComposeSessionCreateDependencies = {},
  ) {
    this.authorizer = authorizer;
    this.deps = deps;
  }

  async create(
    input: MobileComposeCreateInput,
    context: MobileOperationCallContext,
  ): Promise<MobileOperationHandlerResult> {
    if (input.mode === "cli") {
      return this.createCli(input, context);
    }
    return this.createAssistant(input, context);
  }

  private async createCli(
    input: MobileComposeCreateCliInput,
    context: MobileOperationCallContext,
  ): Promise<MobileOperationHandlerResult> {
    const now = (this.deps.now ?? Date.now)();
    if (context.signal.aborted) {
      const code = abortErrorCode(context.signal);
      return rejected(code, `mobile.error.${code}`);
    }
    const authStatus = this.authorizer.checkCliCreate(
      context.auth,
      input.hostId,
      input.workspaceId,
      now,
    );
    if (authStatus === "revoked") {
      return rejected("authorization_revoked", "mobile.error.authorization_revoked");
    }
    if (authStatus !== "allowed") {
      return rejected("forbidden", "mobile.error.compose_permission_denied");
    }

    const readHost = this.deps.getHost ?? getHost;
    const readWorkspace = this.deps.getWorkspace ?? getWorkspace;
    const host = readHost(context.auth.userId, input.hostId);
    if (!host || host.config.enabled === false) {
      return rejected("not_found", "mobile.error.compose_target_not_found");
    }
    const workspace = readWorkspace(context.auth.userId, input.workspaceId);
    if (!workspace || workspace.hostId !== host.id) {
      return rejected("not_found", "mobile.error.compose_target_not_found");
    }

    const scopeCheck = checkWorkspaceScope(
      context.auth.userId,
      host,
      workspace.id,
      this.deps,
    );
    if (!scopeCheck.ok) {
      return rejected(
        scopeCheck.reason === "host_offline" ? "transport_unavailable" : "conflict",
        scopeCheck.reason === "host_offline"
          ? "mobile.error.compose_host_offline"
          : "mobile.error.workspace_unverified",
      );
    }

    const getHostStatus = this.deps.getHostStatus ?? defaultComposeHostStatus;
    const hostStatus = getHostStatus(context.auth.userId, host);
    const support = evaluateComposeProviderSupport(
      context.auth.userId,
      host,
      input.provider,
      hostStatus,
      this.deps,
    );
    if (support !== "supported") {
      if (hostStatus === "offline") {
        return rejected("transport_unavailable", "mobile.error.compose_host_offline");
      }
      return rejected("provider_unsupported", "mobile.error.provider_unsupported");
    }

    if (input.provider === "agy" && input.modelId !== undefined) {
      return rejected("invalid_params", "mobile.error.compose_invalid_params");
    }

    if (context.signal.aborted) {
      const code = abortErrorCode(context.signal);
      return rejected(code, `mobile.error.${code}`);
    }

    let nativeId = "";
    let canonicalSessionId = "";
    let initialPromptAlreadySent = false;
    const providerId = resolveWireProviderId(input.provider);

    try {
      if (input.provider === "codex") {
        const params: Record<string, unknown> = { cwd: scopeCheck.scope.root };
        if (input.modelId) params.model = input.modelId;
        const startCodex = this.deps.startCodexSession ?? defaultStartCodexSession;
        const started = await startCodex({
          userId: context.auth.userId,
          host,
          params,
        });
        nativeId = started.nativeId;
        if (!nativeId) {
          return rejected("upstream_failed", "mobile.error.compose_create_failed");
        }
        (this.deps.registerManagedCodexInput ?? registerManagedCodexInput)(host, nativeId);
        (this.deps.rememberSummary ?? rememberSummary)(
          host.id,
          nativeId,
          mapThread(started.thread),
        );
        canonicalSessionId = gatewaySessionId(host.id, "codex", nativeId);
      } else if (input.provider === "claude") {
        const createClaude = this.deps.createClaudeSession ?? defaultCreateClaudeSession;
        const created = await createClaude({
          userId: context.auth.userId,
          host,
          cwd: scopeCheck.scope.root,
          model: input.modelId ?? null,
          initialPrompt: input.initialPrompt ?? null,
        });
        nativeId =
          created.nativeId ||
          (created.sessionId.startsWith("claude:")
            ? created.sessionId.slice("claude:".length)
            : created.sessionId);
        if (!nativeId) {
          return rejected("upstream_failed", "mobile.error.compose_create_failed");
        }
        initialPromptAlreadySent = input.initialPrompt !== undefined;
        canonicalSessionId = gatewaySessionId(host.id, "claude-code", nativeId);
      } else {
        const supportsAcp = (this.deps.hostSupportsAcp ?? hostSupportsAcp)(host);
        if (supportsAcp && host.config.kind !== "agent") {
          const createAcp = this.deps.createAcpSession ?? defaultCreateAcpSession;
          const state = await createAcp({
            userId: context.auth.userId,
            host,
            cwd: scopeCheck.scope.root,
          });
          nativeId =
            state.acpSessionId ||
            (state.canonicalId.startsWith("agy:")
              ? state.canonicalId.slice("agy:".length)
              : state.canonicalId);
        } else {
          if (!(this.deps.hostSupportsAgy ?? hostSupportsAgy)(host)) {
            return rejected("provider_unsupported", "mobile.error.provider_unsupported");
          }
          nativeId = (this.deps.randomUUID ?? crypto.randomUUID)();
          const openAgy = this.deps.openAgyConversation ?? defaultOpenAgyConversation;
          await openAgy({
            userId: context.auth.userId,
            host,
            conversationId: nativeId,
            cwd: scopeCheck.scope.root,
          });
        }
        if (!nativeId) {
          return rejected("upstream_failed", "mobile.error.compose_create_failed");
        }
        canonicalSessionId = gatewaySessionId(host.id, "agy", nativeId);
      }
      (this.deps.invalidateSessionIndexSnapshots ?? invalidateSessionIndexSnapshots)(
        context.auth.userId,
      );
    } catch {
      if (input.provider === "claude" && input.initialPrompt !== undefined) {
        return {
          state: "outcome_unknown",
          error: {
            code: "operation_outcome_unknown",
            messageKey: "mobile.error.compose_prompt_outcome_unknown",
            safeToRetrySameOperation: false,
          },
        };
      }
      return rejected("upstream_failed", "mobile.error.compose_create_failed");
    }

    if (input.initialPrompt !== undefined && !initialPromptAlreadySent) {
      if (context.signal.aborted) {
        return outcomeUnknownWithRef(
          "conversation",
          canonicalSessionId,
          abortErrorCode(context.signal),
          "mobile.error.compose_prompt_outcome_unknown",
        );
      }
      const postAuth = this.authorizer.checkCliCreate(
        context.auth,
        input.hostId,
        input.workspaceId,
        (this.deps.now ?? Date.now)(),
      );
      if (postAuth !== "allowed") {
        return outcomeUnknownWithRef(
          "conversation",
          canonicalSessionId,
          "authorization_revoked",
          "mobile.error.compose_prompt_outcome_unknown",
        );
      }
      const threadId =
        providerId === "agy"
          ? `agy:${nativeId}`
          : providerId === "claude-code"
            ? `claude:${nativeId}`
            : nativeId;
      try {
        const executeMessage = this.deps.executeMessage ?? executeSessionMessageInput;
        const sent = await executeMessage({
          userId: context.auth.userId,
          host,
          target: { provider: providerId, nativeId, threadId },
          body: {
            text: input.initialPrompt,
            cwd: scopeCheck.scope.root,
            ...(input.modelId ? { model: input.modelId } : {}),
          },
          signal: context.signal,
        });
        if (!sent.ok || context.signal.aborted) {
          return outcomeUnknownWithRef(
            "conversation",
            canonicalSessionId,
            "operation_outcome_unknown",
            "mobile.error.compose_prompt_outcome_unknown",
          );
        }
      } catch {
        return outcomeUnknownWithRef(
          "conversation",
          canonicalSessionId,
          "operation_outcome_unknown",
          "mobile.error.compose_prompt_outcome_unknown",
        );
      }
    }

    return {
      state: "completed",
      resultRef: { kind: "conversation", id: canonicalSessionId },
    };
  }

  private async createAssistant(
    input: MobileComposeCreateAssistantInput,
    context: MobileOperationCallContext,
  ): Promise<MobileOperationHandlerResult> {
    if (context.signal.aborted) {
      const code = abortErrorCode(context.signal);
      return rejected(code, `mobile.error.${code}`);
    }
    const modelService = this.deps.getModelChatService?.() ?? null;
    if (!modelService) {
      return rejected("provider_unsupported", "mobile.error.assistant_unavailable");
    }
    const now = (this.deps.now ?? Date.now)();
    let assistant;
    let projection;
    try {
      assistant = modelService
        .listAssistants(context.auth.userId)
        .find((entry) => entry.id === input.assistantId);
      projection = modelService.listPublicProjection(context.auth.userId);
    } catch {
      return rejected("upstream_failed", "mobile.error.compose_create_failed");
    }
    if (!assistant) {
      return rejected("not_found", "mobile.error.compose_target_not_found");
    }
    const assistantProjection = projection.assistants.find(
      (entry) => entry.id === assistant.id,
    );
    const endpointId = input.endpointId ?? assistant.defaultEndpointId ?? null;
    const modelId = input.modelId ?? assistant.defaultModelId ?? null;
    const hasInitialPrompt = input.initialPrompt !== undefined;

    const authStatus = this.authorizer.checkAssistantCreate(
      context.auth,
      { endpointId, modelId, hasInitialPrompt },
      now,
    );
    if (authStatus === "revoked") {
      return rejected("authorization_revoked", "mobile.error.authorization_revoked");
    }
    if (authStatus !== "allowed") {
      return rejected("forbidden", "mobile.error.compose_permission_denied");
    }

    if (hasInitialPrompt) {
      if (!endpointId || !modelId) {
        return rejected("invalid_params", "mobile.error.compose_model_unavailable");
      }
      const endpoint = projection.endpoints.find((entry) => entry.id === endpointId);
      const model = endpoint?.models.find((entry) => entry.modelId === modelId);
      if (
        !endpoint ||
        !endpoint.available ||
        !model ||
        model.capabilities.streaming !== "supported"
      ) {
        return rejected("provider_unsupported", "mobile.error.compose_model_unavailable");
      }
    } else if (assistantProjection && !assistantProjection.available) {
      return rejected("provider_unsupported", "mobile.error.compose_model_unavailable");
    }

    if (context.signal.aborted) {
      const code = abortErrorCode(context.signal);
      return rejected(code, `mobile.error.${code}`);
    }

    let chatId = "";
    try {
      const chat = modelService.createChat(context.auth.userId, {
        assistantId: assistant.id,
      });
      chatId = chat.id;
    } catch {
      return rejected("upstream_failed", "mobile.error.compose_create_failed");
    }

    if (hasInitialPrompt) {
      if (context.signal.aborted) {
        return outcomeUnknownWithRef(
          "model_chat",
          chatId,
          abortErrorCode(context.signal),
          "mobile.error.compose_prompt_outcome_unknown",
        );
      }
      const postAuth = this.authorizer.checkAssistantCreate(
        context.auth,
        { endpointId, modelId, hasInitialPrompt: true },
        (this.deps.now ?? Date.now)(),
      );
      if (postAuth !== "allowed") {
        return outcomeUnknownWithRef(
          "model_chat",
          chatId,
          "authorization_revoked",
          "mobile.error.compose_prompt_outcome_unknown",
        );
      }
      try {
        modelService.sendMessage(context.auth.userId, chatId, {
          operationId: context.operationId,
          endpointId: endpointId!,
          modelId: modelId!,
          assistantId: assistant.id,
          content: input.initialPrompt!,
        });
      } catch {
        return outcomeUnknownWithRef(
          "model_chat",
          chatId,
          "operation_outcome_unknown",
          "mobile.error.compose_prompt_outcome_unknown",
        );
      }
    }

    return {
      state: "completed",
      resultRef: { kind: "model_chat", id: chatId },
    };
  }
}

async function defaultStartCodexSession(input: {
  readonly userId: string;
  readonly host: HostRow;
  readonly params: Record<string, unknown>;
}): Promise<{ readonly thread: unknown; readonly nativeId: string }> {
  if (input.host.config.kind === "local") {
    const started = await startLocalEphemeralCodexThread({
      userId: input.userId,
      host: input.host,
      params: input.params,
    });
    return { thread: started.thread, nativeId: started.sessionId };
  }
  const connection = connectionFor(input.userId, input.host);
  const result = await connection.request<{ thread?: unknown }>(
    "thread/start",
    input.params,
    90_000,
  );
  const thread = result?.thread;
  const nativeId = String((thread as Record<string, unknown> | undefined)?.id ?? "");
  return { thread, nativeId };
}

async function defaultCreateClaudeSession(input: {
  readonly userId: string;
  readonly host: HostRow;
  readonly cwd: string;
  readonly model: string | null;
  readonly initialPrompt: string | null;
}): Promise<{ readonly sessionId: string; readonly nativeId: string }> {
  return createLocalClaudeSession({
    userId: input.userId,
    host: input.host,
    cwd: input.cwd,
    model: input.model,
    initialPrompt: input.initialPrompt,
  });
}

async function defaultCreateAcpSession(input: {
  readonly userId: string;
  readonly host: HostRow;
  readonly cwd: string;
}): Promise<{ readonly canonicalId: string; readonly acpSessionId: string }> {
  const state = await createAcpSession(input.userId, input.host, input.cwd);
  return { canonicalId: state.canonicalId, acpSessionId: state.acpSessionId };
}

async function defaultOpenAgyConversation(input: {
  readonly userId: string;
  readonly host: HostRow;
  readonly conversationId: string;
  readonly cwd: string;
}): Promise<void> {
  await openAgyConversation(input.userId, input.host, input.conversationId, {
    cwd: input.cwd,
    create: true,
  });
}

function abortErrorCode(signal: AbortSignal): ProtocolError["code"] {
  if (signal.reason instanceof MobileProtocolError) {
    return signal.reason.code;
  }
  return "deadline_exceeded";
}

function rejected(
  code: ProtocolError["code"],
  messageKey: string,
): MobileOperationHandlerResult {
  return {
    state: "rejected",
    error: { code, messageKey, safeToRetrySameOperation: false },
  };
}

function outcomeUnknownWithRef(
  kind: "conversation" | "model_chat",
  id: string,
  code: ProtocolError["code"],
  messageKey: string,
): MobileOperationHandlerResult {
  return {
    state: "outcome_unknown",
    resultRef: { kind, id },
    error: { code, messageKey, safeToRetrySameOperation: false },
  };
}
