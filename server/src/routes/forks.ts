import crypto from "node:crypto";
import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  hostSupportsAgy,
  openAgyConversation,
  sendAgyMessage,
  snapshotAgyState,
} from "../agy.js";
import {
  conversationIdentityKey,
  type ConversationFork,
  type ConversationForkOrigin,
} from "../contracts.js";
import {
  getConversationFork,
  getHost,
  insertConversationFork,
  listConversationForks,
  completeConversationFork,
  updateConversationFork,
} from "../db.js";
import {
  buildForkPreview,
  type ConversationForkKindPreference,
  ForkRequestError,
  type ForkPreview,
  type ForkSourceInput,
  type ForkTargetInput,
} from "../conversationForks.js";
import { connectionFor } from "../hub.js";
import {
  codexInputPermission,
  registerManagedCodexInput,
  withCodexInput,
} from "../codexInput.js";
import {
  CodexCommandRunnerUnavailableError,
  preflightCodexCommandRunner,
} from "../providers/codex/commandRunnerCapability.js";
import { mapThread } from "../sessions.js";
import { invalidateSessionListCache } from "./sessions.js";
import { invalidateSessionIndexSnapshots } from "./conversations.js";

export const forksRouter = express.Router();

type ForkableProvider = "codex" | "agy";

function provider(value: unknown): ForkableProvider {
  if (value === "codex" || value === "agy") return value;
  throw new ForkRequestError(
    "forking is available for Codex and AGY conversations only",
    409,
    "conflict",
  );
}

function identityPart(value: unknown, label: string): string {
  const text = String(value ?? "").trim();
  if (!text || text.length > 500 || /[\u0000-\u001f]/.test(text)) {
    throw new ForkRequestError(`${label} is invalid`, 400, "validation_failed");
  }
  return text;
}

function sourceInput(value: unknown): ForkSourceInput {
  if (!value || typeof value !== "object") {
    throw new ForkRequestError("source is required", 400, "validation_failed");
  }
  const record = value as Record<string, unknown>;
  return {
    providerId: provider(record.providerId),
    hostId: identityPart(record.hostId, "source hostId"),
    nativeId: identityPart(record.nativeId, "source nativeId"),
  };
}

function targetInput(value: unknown): ForkTargetInput {
  if (!value || typeof value !== "object") {
    throw new ForkRequestError("target is required", 400, "validation_failed");
  }
  const record = value as Record<string, unknown>;
  return {
    providerId: provider(record.providerId),
    hostId: identityPart(record.hostId, "target hostId"),
    workspaceId: record.workspaceId ? identityPart(record.workspaceId, "target workspaceId") : null,
  };
}

function providerAvailable(
  host: NonNullable<ReturnType<typeof getHost>>,
  providerId: ForkableProvider,
): boolean {
  if (host.config.enabled === false) return false;
  if (providerId === "agy") return hostSupportsAgy(host);
  return (
    host.config.kind !== "agent" ||
    !Array.isArray(host.config.providers) ||
    host.config.providers.includes("codex")
  );
}

function ensureProviderAvailable(
  host: ReturnType<typeof getHost>,
  providerId: ForkableProvider,
  label: string,
): asserts host is NonNullable<typeof host> {
  if (!host) throw new ForkRequestError(`${label} host was not found`, 404, "not_found");
  if (!providerAvailable(host, providerId)) {
    throw new ForkRequestError(`${providerId} is not available on the ${label} host`, 409, "conflict");
  }
}

function publicFork(row: ReturnType<typeof getConversationFork>, includeContent = false): ConversationFork | null {
  if (!row) return null;
  const {
    userId: _userId,
    contextHash: _contextHash,
    transferredContent,
    ...fork
  } = row;
  return {
    ...fork,
    transferredContent: includeContent ? transferredContent : null,
  };
}

function forkOrigin(row: NonNullable<ReturnType<typeof getConversationFork>>): ConversationForkOrigin {
  return {
    id: row.id,
    sourceConversationId: row.sourceConversationId,
    sourceProviderId: row.sourceProviderId,
    sourceHostId: row.sourceHostId,
    sourceNativeId: row.sourceNativeId,
    sourceTitle: row.sourceTitle,
    kind: row.kind,
    state: row.state,
  };
}

function requestParts(value: unknown): {
  source: ForkSourceInput;
  target: ForkTargetInput;
} {
  const body = (value ?? {}) as Record<string, unknown>;
  return { source: sourceInput(body.source), target: targetInput(body.target) };
}

function forkKindPreference(value: unknown): ConversationForkKindPreference {
  if (value === undefined || value === null || value === "") return "auto";
  if (value === "auto" || value === "native" || value === "context") {
    return value as ConversationForkKindPreference;
  }
  throw new ForkRequestError(
    "fork kind must be auto, native, or context",
    400,
    "validation_failed",
  );
}

function handleError(error: unknown, res: Response): void {
  if (error instanceof ForkRequestError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(502).json({ error: (error as Error).message, code: "upstream_failed" });
}

forksRouter.get("/preview", requireUser, async (req: Request, res: Response) => {
  try {
    const source = sourceInput({
      providerId: req.query.sourceProviderId,
      hostId: req.query.sourceHostId,
      nativeId: req.query.sourceNativeId,
    });
    const target = targetInput({
      providerId: req.query.targetProviderId,
      hostId: req.query.targetHostId,
      workspaceId: req.query.targetWorkspaceId,
    });
    const user = (req as AuthenticatedRequest).user!;
    const sourceHost = getHost(user.id, source.hostId);
    const targetHost = getHost(user.id, target.hostId);
    ensureProviderAvailable(sourceHost, source.providerId, "source");
    ensureProviderAvailable(targetHost, target.providerId, "target");
    const preview = await buildForkPreview(
      user.id,
      source,
      target,
      Number(req.query.turns ?? 6),
      { kind: forkKindPreference(req.query.kind) },
    );
    res.json({ preview });
  } catch (error) {
    handleError(error, res);
  }
});

forksRouter.post("/", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  let source: ForkSourceInput;
  let target: ForkTargetInput;
  let sourceHost: NonNullable<ReturnType<typeof getHost>>;
  let targetHost: NonNullable<ReturnType<typeof getHost>>;
  let preview: ForkPreview;
  let kind: ConversationForkKindPreference;
  try {
    ({ source, target } = requestParts(req.body));
    kind = forkKindPreference(req.body?.kind);
    const foundSourceHost = getHost(user.id, source.hostId);
    const foundTargetHost = getHost(user.id, target.hostId);
    ensureProviderAvailable(foundSourceHost, source.providerId, "source");
    ensureProviderAvailable(foundTargetHost, target.providerId, "target");
    sourceHost = foundSourceHost;
    targetHost = foundTargetHost;
    preview = await buildForkPreview(
      user.id,
      source,
      target,
      Number(req.body?.turns ?? 6),
      { kind },
    );
    if (preview.kind === "context") {
      const expectedHash = String(req.body?.previewHash ?? "");
      if (!/^[a-f0-9]{64}$/i.test(expectedHash) || expectedHash !== preview.contextHash) {
        res.status(409).json({
          error: "source context changed; refresh the preview before creating the fork",
          code: "conflict",
        });
        return;
      }
    }
  } catch (error) {
    handleError(error, res);
    return;
  }

  // buildForkPreview already required a verified PathMapping for the target
  // Workspace; this canonical root is the only cwd authority for the fork.
  const targetRoot = preview.targetWorkspaceRoot;
  const id = crypto.randomUUID();
  const fork = insertConversationFork({
    id,
    userId: user.id,
    sourceConversationId: preview.sourceConversationId,
    sourceProviderId: source.providerId,
    sourceProviderInstanceId: null,
    sourceHostId: source.hostId,
    sourceNativeId: preview.sourceNativeId,
    sourceTitle: preview.sourceTitle,
    targetProviderId: target.providerId,
    targetProviderInstanceId: null,
    targetHostId: target.hostId,
    targetWorkspaceId: target.workspaceId,
    kind: preview.kind,
    state: "creating",
    targetConversationId: null,
    targetNativeId: null,
    transferredContent: preview.content,
    contextHash: preview.contextHash,
    error: null,
  });

  let targetNativeId: string | null = null;
  try {
    let session: Record<string, unknown>;
    if (preview.kind === "native") {
      const connection = connectionFor(user.id, sourceHost);
      const result = await connection.request<{ thread?: unknown }>(
        "thread/fork",
        {
          threadId: source.nativeId,
          cwd: targetRoot || undefined,
          excludeTurns: true,
        },
        90_000,
      );
      const thread = result.thread as Record<string, unknown> | undefined;
      targetNativeId = String(thread?.id ?? "");
      if (!targetNativeId) throw new Error("Codex did not return the forked thread ID");
      registerManagedCodexInput(
        targetHost,
        targetNativeId,
        codexInputPermission(sourceHost, source.nativeId) ?? undefined,
      );
      const mapped = mapThread(thread);
      session = {
        ...mapped,
        cwd: targetRoot ?? mapped.cwd,
        provider: "codex",
      };
    } else if (target.providerId === "codex") {
      const connection = connectionFor(user.id, targetHost);
      await preflightCodexCommandRunner({
        request: connection,
        host: targetHost,
        permission: "default",
        cwd: targetRoot,
      });
      const started = await connection.request<{ thread?: unknown }>(
        "thread/start",
        targetRoot ? { cwd: targetRoot } : {},
        90_000,
      );
      const thread = started.thread as Record<string, unknown> | undefined;
      targetNativeId = String(thread?.id ?? "");
      if (!targetNativeId) throw new Error("Codex did not return a new thread ID");
      const newThreadId = targetNativeId;
      registerManagedCodexInput(targetHost, newThreadId);
      await withCodexInput(targetHost, newThreadId, "structured", (dispatch) => dispatch(() => connection.request(
        "turn/start",
        {
          threadId: newThreadId,
          clientUserMessageId: crypto.randomUUID(),
          input: [{ type: "text", text: preview.content ?? "" }],
        },
        60_000,
      )));
      const mapped = mapThread(thread);
      session = {
        ...mapped,
        cwd: targetRoot ?? mapped.cwd,
        provider: "codex",
      };
    } else {
      targetNativeId = crypto.randomUUID();
      const state = await openAgyConversation(user.id, targetHost, targetNativeId, {
        cwd: targetRoot ?? null,
        create: true,
      });
      await sendAgyMessage(user.id, targetHost, targetNativeId, preview.content ?? "");
      session = { ...snapshotAgyState(state).session, provider: "agy" };
    }

    if (!targetNativeId) throw new Error("target Provider returned an empty conversation ID");
    const targetConversationId = conversationIdentityKey({
      providerId: target.providerId,
      hostId: target.hostId,
      nativeId: targetNativeId,
    });
    const ready = completeConversationFork(user.id, id, targetConversationId, targetNativeId);
    if (!ready) throw new Error("fork record could not be updated");
    invalidateSessionListCache(user.id, target.hostId);
    invalidateSessionIndexSnapshots(user.id);
    const origin = forkOrigin(ready);
    res.status(201).json({
      fork: publicFork(ready, true),
      session: {
        ...session,
        id: target.providerId === "agy" ? `agy:${targetNativeId}` : targetNativeId,
        nativeId: targetNativeId,
        hostId: target.hostId,
        identityKey: targetConversationId,
        forkOrigin: origin,
      },
    });
  } catch (error) {
    const message = (error as Error).message;
    const targetConversationId =
      targetNativeId === null
        ? null
        : conversationIdentityKey({
            providerId: target.providerId,
            hostId: target.hostId,
            nativeId: targetNativeId,
          });
    const failed = updateConversationFork(user.id, id, {
      state: "failed",
      targetConversationId,
      targetNativeId,
      error: message.slice(0, 1_000),
    });
    if (error instanceof CodexCommandRunnerUnavailableError) {
      res.status(error.status).json({
        ...error.toHttpBody(),
        fork: publicFork(failed, true),
      });
      return;
    }
    res.status(502).json({
      error: message,
      code: "upstream_failed",
      fork: publicFork(failed, true),
    });
  }
});

forksRouter.get("/", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const conversationId = String(req.query.conversationId ?? "").trim();
  if (!conversationId || conversationId.length > 1_000) {
    res.status(400).json({ error: "conversationId is required", code: "validation_failed" });
    return;
  }
  res.json({
    forks: listConversationForks(user.id, conversationId).map((row) => publicFork(row)),
  });
});

forksRouter.get("/:forkId", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const row = getConversationFork(user.id, String(req.params.forkId));
  if (!row) {
    res.status(404).json({ error: "fork not found", code: "not_found" });
    return;
  }
  res.json({ fork: publicFork(row, true) });
});
