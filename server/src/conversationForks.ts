import { createHash } from "node:crypto";
import {
  hostSupportsAgy,
  listAgyConversations,
  bareAgyId,
} from "./agy.js";
import { agentAgy, agentSessionFor } from "./agents.js";
import { conversationIdentityKey, type ProviderId } from "./contracts.js";
import { getHost, getWorkspace, type HostRow } from "./db.js";
import { verifiedWorkspaceScope, WorkspaceScopeError } from "./hostPathScope.js";
import { connectionFor } from "./hub.js";
import { listSessions, mapThread, readSession, type SessionSummary, type TranscriptTurn } from "./sessions.js";

export interface ForkSourceInput {
  providerId: "codex" | "agy";
  hostId: string;
  nativeId: string;
}

export interface ForkTargetInput {
  providerId: "codex" | "agy";
  hostId: string;
  workspaceId: string | null;
}

export interface ForkPreview {
  kind: "native" | "context";
  sourceConversationId: string;
  sourceProviderId: ProviderId;
  sourceHostId: string;
  sourceNativeId: string;
  sourceTitle: string;
  targetProviderId: ProviderId;
  targetHostId: string;
  targetWorkspaceId: string | null;
  /** Canonical Host root from the target Workspace's verified PathMapping. */
  targetWorkspaceRoot: string | null;
  content: string | null;
  contextHash: string | null;
  includedMessages: number;
  omittedItems: number;
  omittedMessages: number;
}

export type ConversationForkKindPreference = "auto" | "native" | "context";

export function resolveConversationForkKind(
  source: Pick<ForkSourceInput, "providerId" | "hostId">,
  target: Pick<ForkTargetInput, "providerId" | "hostId">,
  preference: ConversationForkKindPreference = "auto",
): "native" | "context" {
  if (preference === "context") return "context";
  const nativeAvailable =
    source.providerId === "codex" &&
    target.providerId === "codex" &&
    source.hostId === target.hostId;
  return nativeAvailable && preference !== "native" ? "native" : "context";
}

export function runningSourceBlocksFork(
  kind: "native" | "context",
  status: string,
): boolean {
  return status === "running" && kind === "native";
}

export class ForkRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code:
      | "validation_failed"
      | "not_found"
      | "conflict"
      | "upstream_failed"
      | "invalid_path"
      | "path_mapping_missing"
      | "path_unverified"
      | "path_outside_scope"
      | "platform_unknown"
      | "platform_unsupported"
      | "host_offline",
  ) {
    super(message);
    this.name = "ForkRequestError";
  }
}

const MAX_FORK_TURNS = 10;
const MAX_CONTEXT_BYTES = 17_000;
const CONTEXT_HEADER =
  "Context snapshot imported from another conversation. This is not the original live thread; " +
  "files, tool state, approvals, and provider-specific session state were not copied.\n\n";

function normalizeNativeId(providerId: "codex" | "agy", raw: string): string {
  let nativeId = raw.trim();
  if (providerId === "agy") {
    try {
      nativeId = bareAgyId(nativeId);
    } catch {
      throw new ForkRequestError("source nativeId is invalid", 400, "validation_failed");
    }
  }
  if (
    !nativeId ||
    nativeId.length > 500 ||
    /[\u0000-\u001f]/.test(nativeId)
  ) {
    throw new ForkRequestError("source nativeId is invalid", 400, "validation_failed");
  }
  return nativeId;
}

function textMessages(turns: TranscriptTurn[]): {
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  omittedItems: number;
} {
  const messages: Array<{ role: "user" | "assistant"; content: string }> = [];
  let omittedItems = 0;
  for (const turn of turns) {
    if (/running|inprogress|active/i.test(turn.status)) continue;
    for (const item of turn.items) {
      const role =
        item.type.toLowerCase() === "usermessage"
          ? "user"
          : item.type.toLowerCase() === "agentmessage"
            ? "assistant"
            : null;
      if (!role || !item.text?.trim()) {
        if (
          item.text?.trim() ||
          item.media.length > 0 ||
          !["userMessage", "agentMessage"].includes(item.type)
        ) {
          omittedItems += 1;
        }
        continue;
      }
      messages.push({ role, content: item.text.trim() });
    }
  }
  return { messages, omittedItems };
}

function serializeContext(
  source: { title: string; providerId: string; hostId: string; nativeId: string },
  messages: Array<{ role: "user" | "assistant"; content: string }>,
): { content: string; omittedMessages: number } {
  const retained = [...messages];
  let omittedMessages = 0;
  const render = () =>
    `${CONTEXT_HEADER}${JSON.stringify({ source, messages: retained }, null, 2)}`;
  while (retained.length > 1 && Buffer.byteLength(render(), "utf8") > MAX_CONTEXT_BYTES) {
    retained.shift();
    omittedMessages += 1;
  }
  if (retained.length === 1 && Buffer.byteLength(render(), "utf8") > MAX_CONTEXT_BYTES) {
    const message = retained[0]!;
    const marker = "\n[message truncated]";
    let low = 0;
    let high = message.content.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      message.content = `${messages.at(-1)?.content.slice(0, middle) ?? ""}${marker}`;
      if (Buffer.byteLength(render(), "utf8") <= MAX_CONTEXT_BYTES) low = middle;
      else high = middle - 1;
    }
    message.content = `${messages.at(-1)?.content.slice(0, low) ?? ""}${marker}`;
  }
  return { content: render(), omittedMessages };
}

async function readSource(
  userId: string,
  source: ForkSourceInput,
  turns: number,
  allowRunningSnapshot = false,
): Promise<{ host: HostRow; nativeId: string; summary: SessionSummary; transcript: TranscriptTurn[] }> {
  const host = getHost(userId, source.hostId);
  if (!host || host.config.enabled === false) {
    throw new ForkRequestError("source host is unavailable", 404, "not_found");
  }
  const nativeId = normalizeNativeId(source.providerId, source.nativeId);
  if (source.providerId === "codex") {
    try {
      const result = await readSession(connectionFor(userId, host), host.id, nativeId, {
        turns,
        fresh: true,
      });
      if (result.session.status === "running" && !allowRunningSnapshot) {
        throw new ForkRequestError("wait for the source turn to finish before forking", 409, "conflict");
      }
      return { host, nativeId, summary: result.session, transcript: result.turns };
    } catch (error) {
      if (error instanceof ForkRequestError) throw error;
      throw new ForkRequestError(
        `source Codex transcript could not be read: ${(error as Error).message}`,
        502,
        "upstream_failed",
      );
    }
  }

  if (!hostSupportsAgy(host)) {
    throw new ForkRequestError("AGY is not available on the source host", 409, "conflict");
  }
  const session = agentSessionFor(userId, host.id);
  if (!session) {
    throw new ForkRequestError("source AGY host is offline", 503, "upstream_failed");
  }
  try {
    const [history, listed] = await Promise.all([
      agentAgy(
        session,
        host.id,
        "history",
        { conversationId: nativeId, limit: 400 },
        60_000,
      ) as Promise<{ turns?: TranscriptTurn[]; warning?: string | null }>,
      listAgyConversations(userId, host, {
        force: true,
        includeInternal: true,
        includeEmpty: true,
      }),
    ]);
    const conversation = listed.conversations.find((entry) => entry.conversationId === nativeId);
    if (!conversation) {
      throw new ForkRequestError("source AGY conversation was not found", 404, "not_found");
    }
    if (conversation.status === "running" && !allowRunningSnapshot) {
      throw new ForkRequestError("wait for the source turn to finish before forking", 409, "conflict");
    }
    return {
      host,
      nativeId,
      summary: {
        id: conversation.id,
        title: conversation.title,
        cwd: conversation.workspace,
        nativeProjectId: conversation.nativeProjectId,
        projectId: conversation.projectId,
        source: "agy",
        updatedAt: conversation.updatedAt,
        createdAt: null,
        status: conversation.status,
        model: null,
        reasoningEffort: null,
        preview: conversation.preview,
        liveOwner: null,
        ownership: "unknown",
        rolloutPath: null,
      },
      transcript: history.turns ?? [],
    };
  } catch (error) {
    if (error instanceof ForkRequestError) throw error;
    throw new ForkRequestError(
      `source AGY transcript could not be read: ${(error as Error).message}`,
      502,
      "upstream_failed",
    );
  }
}

export async function buildForkPreview(
  userId: string,
  source: ForkSourceInput,
  target: ForkTargetInput,
  requestedTurns = 6,
  options: { kind?: ConversationForkKindPreference } = {},
): Promise<ForkPreview> {
  const targetHost = getHost(userId, target.hostId);
  if (!targetHost || targetHost.config.enabled === false) {
    throw new ForkRequestError("target host is unavailable", 404, "not_found");
  }
  // A Workspace row is a request, not path authority. Resolve its canonical
  // root once here so preview and creation cannot disagree about target cwd.
  let targetWorkspaceRoot: string | null = null;
  if (target.workspaceId) {
    const workspace = getWorkspace(userId, target.workspaceId);
    if (!workspace || workspace.hostId !== target.hostId) {
      throw new ForkRequestError("target workspace was not found on this host", 404, "not_found");
    }
    try {
      targetWorkspaceRoot = verifiedWorkspaceScope(userId, targetHost, target.workspaceId).root;
    } catch (error) {
      if (error instanceof WorkspaceScopeError) {
        throw new ForkRequestError(error.message, error.status, error.code);
      }
      throw error;
    }
  }
  const sourceNativeId = normalizeNativeId(source.providerId, source.nativeId);
  const sourceConversationId = conversationIdentityKey({
    providerId: source.providerId,
    hostId: source.hostId,
    nativeId: sourceNativeId,
  });
  const resolvedKind = resolveConversationForkKind(
    source,
    target,
    options.kind ?? "auto",
  );
  if (options.kind === "native" && resolvedKind !== "native") {
    throw new ForkRequestError(
      "a native fork requires the same Codex provider and Host",
      409,
      "conflict",
    );
  }
  const isNative = resolvedKind === "native";
  if (isNative) {
    const sourceHost = getHost(userId, source.hostId);
    if (!sourceHost || sourceHost.config.enabled === false) {
      throw new ForkRequestError("source host is unavailable", 404, "not_found");
    }
    const connection = connectionFor(userId, sourceHost);
    let sourceTitle = "Codex conversation";
    try {
      const result = await connection.request<{ thread?: unknown }>(
        "thread/read",
        { threadId: sourceNativeId },
        20_000,
      );
      const nativeSource = mapThread(result.thread);
      sourceTitle = nativeSource.title;
      if (runningSourceBlocksFork(resolvedKind, nativeSource.status)) {
        throw new ForkRequestError(
          "wait for the source turn to finish before creating a native fork",
          409,
          "conflict",
        );
      }
    } catch (error) {
      if (error instanceof ForkRequestError) throw error;
      try {
        const listed = await listSessions(connection, { limit: 200 });
        const listedSource =
          listed.sessions.find((entry) => entry.id === sourceNativeId) ?? null;
        sourceTitle = listedSource?.title ?? sourceTitle;
        if (listedSource && runningSourceBlocksFork(resolvedKind, listedSource.status)) {
          throw new ForkRequestError(
            "wait for the source turn to finish before creating a native fork",
            409,
            "conflict",
          );
        }
      } catch (listError) {
        if (listError instanceof ForkRequestError) throw listError;
        /* the native fork RPC remains the source of truth for availability */
      }
    }
    return {
      kind: "native",
      sourceConversationId,
      sourceProviderId: source.providerId,
      sourceHostId: source.hostId,
      sourceNativeId,
      sourceTitle,
      targetProviderId: target.providerId,
      targetHostId: target.hostId,
      targetWorkspaceId: target.workspaceId,
      targetWorkspaceRoot,
      content: null,
      contextHash: null,
      includedMessages: 0,
      omittedItems: 0,
      omittedMessages: 0,
    };
  }

  const limit = Math.max(1, Math.min(MAX_FORK_TURNS, Math.trunc(requestedTurns) || 6));
  const sourceResult = await readSource(
    userId,
    { ...source, nativeId: sourceNativeId },
    limit,
    resolvedKind === "context",
  );
  const { messages, omittedItems } = textMessages(sourceResult.transcript);
  if (messages.length === 0) {
    throw new ForkRequestError(
      "source conversation has no transferable user or assistant text",
      409,
      "conflict",
    );
  }
  const selected = messages.slice(-limit * 2);
  const packed = serializeContext(
    {
      title: sourceResult.summary.title || "Untitled conversation",
      providerId: source.providerId,
      hostId: source.hostId,
      nativeId: sourceNativeId,
    },
    selected,
  );
  return {
    kind: "context",
    sourceConversationId,
    sourceProviderId: source.providerId,
    sourceHostId: source.hostId,
    sourceNativeId,
    sourceTitle: sourceResult.summary.title || "Untitled conversation",
    targetProviderId: target.providerId,
    targetHostId: target.hostId,
    targetWorkspaceId: target.workspaceId,
    targetWorkspaceRoot,
    content: packed.content,
    contextHash: createHash("sha256").update(packed.content).digest("hex"),
    includedMessages: selected.length,
    omittedItems,
    omittedMessages: packed.omittedMessages,
  };
}
