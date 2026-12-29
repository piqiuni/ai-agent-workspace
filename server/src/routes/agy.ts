import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { getConversationState, getHost } from "../db.js";
import { conversationIdentityKey } from "../contracts.js";
import {
  bareAgyId,
  hostSupportsAgy,
  interruptAgyConversation,
  listAgyConversations,
  openAgyConversation,
  readAgySwarm,
  sendAgyMessage,
  snapshotAgyState,
  subscribeAgyState,
} from "../agy.js";
import {
  AgySwarmError,
  getLocalAgySwarmSummary,
  parseAgySwarmQuery,
  startAgySwarmStream,
} from "../agySwarm/index.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";
import { requestAbortSignal } from "../requestAbortSignal.js";
import {
  AcpProviderError,
  acpSessionFor,
  acpSessionSnapshot,
  cancelAcpPrompt,
  hostSupportsAcp,
  listAcpSessionsForHost,
  setAcpConfigOption,
  startAcpPrompt,
  subscribeAcpState,
} from "../providers/acp.js";
import { syncAcpPromptConfig } from "../providers/acp/commands.js";
import { registerAgyConfigRoute } from "./agyConfigRoute.js";
import {
  ImageAttachmentError,
  prepareImagePayloads,
  type PreparedImagePayload,
} from "../sessions/imagePayload.js";
import { resolveSessionAttachments } from "../sessions/inputAttachments.js";
import {
  discoverLocalAgySessions,
  LocalAgySessionError,
  readLocalAgySessionTranscript,
  type LocalAgySessionSummary,
} from "../sessions/localAgySessions.js";
import {
  discoverRemoteAgySessions,
  readRemoteAgySessionTranscript,
  recordRemoteAgySpeedEvent,
  REMOTE_AGY_ACTIVE_POLL_MS,
  REMOTE_AGY_IDLE_POLL_MS,
} from "../sessions/remoteAgySessions.js";
import { findLocalPaseoAgentForUnderlying } from "../sessions/localPaseoSessions.js";
import { enrichNativeSessionWithPaseo } from "../sessions/paseoMerge.js";
import { startLocalAgyLiveTail } from "../sessions/localAgyTail.js";
import {
  interruptLocalAgyResume,
  LocalAgyResumeError,
  sendLocalAgyResumeMessage,
} from "../providers/agy/localResume.js";
import { ensureAcpSessionForMessage } from "../providers/agy/acpHydrate.js";
import { recordSpeedEvent } from "../usage/speedTracker.js";
import { notifySessionUsageChanged } from "../usage/sync.js";
import { captureTurnCheckpointSafe, checkpointLabelFromText } from "../git/checkpoints.js";
import { sessionRuntimeDefaults } from "../sessionRuntimeDefaults.js";
import { MentionRequestError } from "../mentions.js";
import { resolveOutboundMentionContext } from "../mentions/injectWorkspaceMentions.js";
import { cachedSession } from "../sessions.js";

export const agyRouter = express.Router();

function contextOf(
  req: Request,
  res: Response,
): { userId: string; host: ReturnType<typeof getHost> } | null {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found" });
    return null;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return null;
  }
  if (!hostSupportsAgy(host) && !hostSupportsAcp(host)) {
    res.status(404).json({ error: "AGY is not available on this host" });
    return null;
  }
  return { userId: user.id, host };
}

function enrichLocalAgyForHost(
  userId: string,
  hostId: string,
  summary: LocalAgySessionSummary,
): LocalAgySessionSummary {
  const identityKey = conversationIdentityKey({
    providerId: "agy",
    hostId,
    nativeId: summary.conversationId,
  });
  const saved = getConversationState(userId, identityKey);
  const savedCustomTitle = saved?.customTitle ?? null;
  const paseoActive = findLocalPaseoAgentForUnderlying("agy", summary.conversationId);
  const paseoArchived = paseoActive
    ? null
    : findLocalPaseoAgentForUnderlying("agy", summary.conversationId, { includeArchived: true });
  const paseo = paseoActive ?? paseoArchived;
  const enriched = enrichNativeSessionWithPaseo(summary, paseo, { savedCustomTitle });
  const paseoArchivedAt = paseoArchived?.archivedAt ?? paseoArchived?.updatedAt ?? 0;
  const unarchivedOverride = Boolean(
    saved?.unarchivedAt && !saved.archived && saved.unarchivedAt >= paseoArchivedAt,
  );
  const effectiveArchived =
    Boolean(saved?.archived) ||
    (!unarchivedOverride && (summary.archived || (!paseoActive && Boolean(paseoArchived))));
  return { ...enriched, archived: effectiveArchived };
}

agyRouter.get("/:id/agy/conversations", requireUser, async (req: Request, res: Response) => {
  const context = contextOf(req, res);
  if (!context?.host) return;
  try {
    if (hostSupportsAgy(context.host)) {
      const result = await listAgyConversations(context.userId, context.host, {
        force: String(req.query.refresh ?? "") === "1",
        search: req.query.search ? String(req.query.search) : undefined,
        includeInternal: String(req.query.internal ?? "") === "1",
        includeEmpty: String(req.query.empty ?? "") === "1",
      });
      if (!hostSupportsAcp(context.host)) {
        res.json(result);
        return;
      }
      const search = String(req.query.search ?? "").trim().toLowerCase();
      const acpConversations = await Promise.all(
        listAcpSessionsForHost(context.userId, context.host.id)
          .filter(
            (state) =>
              !search ||
              state.title.toLowerCase().includes(search) ||
              state.cwd.toLowerCase().includes(search),
          )
          .map(async (state) => ({
            id: state.canonicalId,
            conversationId: state.acpSessionId,
            title: state.title,
            preview: state.turns.at(-1)?.items.values().next().value?.text ?? "",
            workspace: state.cwd,
            workspaces: [state.cwd],
            updatedAt: state.updatedAt,
            numSteps: state.toolCallIds.size,
            internal: false,
            archived: false,
            nativeProjectId: null,
            projectId: null,
            dbBytes: 0,
            status: state.status === "running" ? "running" : "idle",
            provider: "agy",
            swarmSummary:
              context.host!.config.kind === "local"
                ? await getLocalAgySwarmSummary(state.acpSessionId)
                : null,
          })),
      );
      res.json({
        ...result,
        conversations: [...result.conversations, ...acpConversations],
      });
      return;
    }
    const search = String(req.query.search ?? "").trim().toLowerCase();
    const acpConversations = await Promise.all(
      listAcpSessionsForHost(context.userId, context.host.id)
        .filter(
          (state) =>
            !search ||
            state.title.toLowerCase().includes(search) ||
            state.cwd.toLowerCase().includes(search),
        )
        .map(async (state) => ({
          id: state.canonicalId,
          conversationId: state.acpSessionId,
          title: state.title,
          preview: state.turns.at(-1)?.items.values().next().value?.text ?? "",
          workspace: state.cwd,
          workspaces: [state.cwd],
          updatedAt: state.updatedAt,
          numSteps: state.toolCallIds.size,
          internal: false,
          archived: false,
          nativeProjectId: null,
          projectId: null,
          dbBytes: 0,
          status: state.status === "running" ? "running" : "idle",
          provider: "agy",
          swarmSummary:
            context.host!.config.kind === "local"
              ? await getLocalAgySwarmSummary(state.acpSessionId)
              : null,
        })),
    );
    const seenIds = new Set(acpConversations.map((entry) => entry.conversationId));
    const includeArchived = String(req.query.archived ?? "") === "1";
    const discoveredConversations =
      context.host.config.kind === "local"
        ? discoverLocalAgySessions({
            search,
            includeInternal: String(req.query.internal ?? "") === "1",
          })
            .filter((entry) => !seenIds.has(entry.conversationId))
            .map((rawEntry) => {
              const entry = enrichLocalAgyForHost(context.userId, context.host!.id, rawEntry);
              return {
                id: entry.id,
                conversationId: entry.conversationId,
                title: entry.title,
                preview: entry.preview ?? "",
                workspace: entry.cwd,
                workspaces: entry.cwd ? [entry.cwd] : [],
                updatedAt: entry.updatedAt,
                numSteps: entry.numSteps,
                internal: entry.internal,
                archived: entry.archived,
                nativeProjectId: null,
                projectId: null,
                dbBytes: 0,
                status: entry.status === "running" ? "running" : "idle",
                provider: "agy",
                source: entry.source,
                originSource: entry.originSource ?? null,
                paseoAgentId: entry.paseoAgentId ?? null,
                paseoProvider: entry.paseoProvider ?? null,
                externalBusy: entry.externalBusy,
                canDirectResume: entry.canDirectResume,
                model: entry.model,
                turnCount: entry.turnCount,
                tokenUsage: entry.tokenUsage,
                swarmSummary: null,
              };
            })
            .filter((entry) => includeArchived || !entry.archived)
        : context.host.config.kind === "ssh"
          ? (
              await discoverRemoteAgySessions(context.host.config, {
                search,
                limit: 200,
              }).catch(() => [])
            )
              .filter((entry) => !seenIds.has(entry.conversationId))
              .map((entry) => ({
                id: entry.id,
                conversationId: entry.conversationId,
                title: entry.title,
                preview: entry.preview ?? "",
                workspace: entry.cwd,
                workspaces: entry.cwd ? [entry.cwd] : [],
                updatedAt: entry.updatedAt,
                numSteps: 0,
                internal: entry.internal,
                archived: entry.archived,
                nativeProjectId: null,
                projectId: null,
                dbBytes: 0,
                status: "idle" as const,
                provider: "agy" as const,
                source: entry.source,
                originSource: null,
                paseoAgentId: null,
                paseoProvider: null,
                externalBusy: false,
                canDirectResume: false,
                model: entry.model,
                turnCount: 0,
                tokenUsage: null,
                swarmSummary: null,
              }))
              .filter((entry) => includeArchived || !entry.archived)
          : [];
    res.json({ conversations: [...acpConversations, ...discoveredConversations], warning: null });
  } catch (error) {
    res.status(502).json({ error: (error as Error).message });
  }
});

agyRouter.get(
  "/:id/agy/conversations/:cid",
  requireUser,
  async (req: Request, res: Response) => {
    const context = contextOf(req, res);
    if (!context?.host) return;
    try {
      const cid = String(req.params.cid);
      const acp = acpSessionFor(context.userId, context.host.id, cid);
      if (acp) {
        res.json({ ...acpSessionSnapshot(acp), provider: "agy" });
        return;
      }
      if (!hostSupportsAgy(context.host)) {
        if (context.host.config.kind === "local") {
          const result = readLocalAgySessionTranscript(cid, {
            turns: Number(req.query.turns ?? 60),
          });
          res.json({
            ...result,
            session: enrichLocalAgyForHost(context.userId, context.host.id, result.session),
            provider: "agy",
          });
          return;
        }
        if (context.host.config.kind === "ssh") {
          const result = await readRemoteAgySessionTranscript(context.host.config, cid, {
            turns: Number(req.query.turns ?? 60),
          });
          if (result) {
            res.json({
              ...result,
              provider: "agy",
            });
            return;
          }
        }
        res.status(404).json({ error: "AGY conversation not found", code: "not_found" });
        return;
      }
      bareAgyId(cid);
      const state = await openAgyConversation(context.userId, context.host, cid);
      res.json({ ...snapshotAgyState(state), provider: "agy" });
    } catch (error) {
      if (error instanceof LocalAgySessionError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      res.status(502).json({ error: (error as Error).message });
    }
  },
);

agyRouter.get(
  "/:id/agy/conversations/:cid/swarm",
  requireUser,
  async (req: Request, res: Response) => {
    const context = contextOf(req, res);
    if (!context?.host) return;
    try {
      const cid = bareAgyId(String(req.params.cid));
      const query = parseAgySwarmQuery(req.query as Record<string, unknown>);
      const result = await readAgySwarm(context.userId, context.host, cid, query);
      res.json(result);
    } catch (error) {
      if (error instanceof AgySwarmError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      const message = (error as Error).message;
      if (/invalid agy conversation id/i.test(message)) {
        res.status(400).json({ error: message, code: "validation_failed" });
        return;
      }
      res.status(502).json({ error: message, code: "upstream_failed" });
    }
  },
);

agyRouter.get(
  "/:id/agy/conversations/:cid/stream",
  requireUser,
  async (req: Request, res: Response) => {
    const context = contextOf(req, res);
    if (!context?.host) return;
    const cid = String(req.params.cid);
    const acp = acpSessionFor(context.userId, context.host.id, cid);
    if (acp) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      let nextId = 0;
      let streamClosed = false;
      let liveTail: ReturnType<typeof startLocalAgyLiveTail> | null = null;
      const send = (event: string, data: unknown): void => {
        if (streamClosed || res.writableEnded || res.destroyed) return;
        nextId += 1;
        res.write(`id: ${nextId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      const unsubscribe = subscribeAcpState(acp, (event, data) => {
        send(event, data);
        if (
          event === "handoff" &&
          !streamClosed &&
          !liveTail &&
          context.host!.config.kind === "local"
        ) {
          try {
            liveTail = startLocalAgyLiveTail({
              conversationId: acp.acpSessionId,
              turns: 80,
              userId: context.userId,
              hostId: context.host!.id,
              hostName: context.host!.config.name,
              enrichSession: (summary) =>
                enrichLocalAgyForHost(context.userId, context.host!.id, summary),
              send,
            });
          } catch {
            /* local transcript may not exist yet for synthetic/ephemeral ACP sessions */
          }
        }
      });
      let stopSwarm: (() => void) | null = null;
      try {
        const swarmCid = bareAgyId(acp.acpSessionId);
        stopSwarm = startAgySwarmStream({
          userId: context.userId,
          host: context.host,
          conversationId: swarmCid,
          send: (event, data) => send(event, data),
        });
      } catch {
        /* non-UUID ACP session id has no local swarm directory */
      }
      req.on("close", () => {
        streamClosed = true;
        liveTail?.stop();
        stopSwarm?.();
        unsubscribe();
      });
      return;
    }
    if (!hostSupportsAgy(context.host) && context.host.config.kind === "local") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      let nextId = 0;
      let closed = false;
      const send = (event: string, data: unknown): void => {
        if (closed || res.writableEnded || res.destroyed) return;
        nextId += 1;
        res.write(`id: ${nextId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      let liveTail: ReturnType<typeof startLocalAgyLiveTail>;
      try {
        liveTail = startLocalAgyLiveTail({
          conversationId: cid,
          turns: 80,
          userId: context.userId,
          hostId: context.host.id,
          hostName: context.host.config.name,
          enrichSession: (summary) => enrichLocalAgyForHost(context.userId, context.host!.id, summary),
          send,
        });
      } catch (error) {
        const message =
          error instanceof LocalAgySessionError ? error.message : (error as Error).message;
        send("error", { message });
        res.end();
        return;
      }
      let stopSwarm: (() => void) | null = null;
      try {
        stopSwarm = startAgySwarmStream({
          userId: context.userId,
          host: context.host,
          conversationId: bareAgyId(cid),
          send,
        });
      } catch {
        /* non-UUID local AGY id has no swarm dir */
      }
      req.on("close", () => {
        closed = true;
        liveTail.stop();
        stopSwarm?.();
      });
      return;
    }
    if (!hostSupportsAgy(context.host) && context.host.config.kind === "ssh") {
      const hostConfig = context.host.config;
      let initial: Awaited<ReturnType<typeof readRemoteAgySessionTranscript>>;
      try {
        initial = await readRemoteAgySessionTranscript(hostConfig, cid, { turns: 80 });
      } catch (error) {
        res.status(502).json({
          error: (error as Error).message || "could not read remote AGY session transcript",
          code: "upstream_failed",
        });
        return;
      }
      if (!initial) {
        res.status(404).json({ error: "AGY conversation not found", code: "not_found" });
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      let nextId = 0;
      let closed = false;
      let timer: NodeJS.Timeout | null = null;
      let lastSig = JSON.stringify([initial.session, initial.turns.length, initial.turns.at(-1) ?? null]);
      let lastRunning = initial.session.status === "running";
      const recordSpeed = (snap: NonNullable<typeof initial>, isInitial: boolean): void =>
        recordRemoteAgySpeedEvent({ userId: context.userId, hostId: context.host!.id, hostName: hostConfig.name, sessionId: `agy:${cid}`, snapshot: snap as unknown as { session: Record<string, unknown>; usage?: unknown }, isInitial });
      const send = (event: string, data: unknown): void => {
        if (closed || res.writableEnded || res.destroyed) return;
        nextId += 1;
        res.write(`id: ${nextId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      recordSpeed(initial, true);
      send("meta", { session: initial.session });
      send("snapshot", { ...initial, provider: "agy" });
      const schedule = (): void => {
        timer = setTimeout(async () => {
          if (closed) return;
          try {
            const snap = await readRemoteAgySessionTranscript(hostConfig, cid, { turns: 80 });
            if (closed) return;
            if (snap) {
              lastRunning = snap.session.status === "running";
              recordSpeed(snap, false);
              const sig = JSON.stringify([snap.session, snap.turns.length, snap.turns.at(-1) ?? null]);
              if (sig !== lastSig) { lastSig = sig; send("snapshot", { ...snap, provider: "agy" }); }
            }
          } catch { /* transient SSH read failure; retry on next tick */ }
          if (!closed) schedule();
        }, lastRunning ? REMOTE_AGY_ACTIVE_POLL_MS : REMOTE_AGY_IDLE_POLL_MS);
      };
      req.on("close", () => {
        closed = true;
        if (timer) clearTimeout(timer);
      });
      schedule();
      return;
    }
    let state;
    try {
      if (!hostSupportsAgy(context.host)) {
        res.status(404).json({ error: "AGY conversation not found", code: "not_found" });
        return;
      }
      bareAgyId(cid);
      state = await openAgyConversation(context.userId, context.host, cid);
    } catch (error) {
      res.status(502).json({ error: (error as Error).message });
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    let nextId = 0;
    const send = (event: string, data: unknown): void => {
      if (res.writableEnded || res.destroyed) return;
      nextId += 1;
      res.write(`id: ${nextId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      if (event === "status" || event === "delta" || event === "item") {
        const rec = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
        const textChunk = typeof rec?.delta === "string" ? rec.delta : typeof rec?.text === "string" ? rec.text : "";
        recordSpeedEvent({
          userId: context.userId, hostId: context.host!.id, hostName: context.host!.config.name,
          provider: "agy", sessionId: `agy:${state.conversationId}`,
          deltaOutputTokens: textChunk ? Math.max(1, Math.ceil(textChunk.length / 4)) : 0,
          active: event === "status" ? rec?.status === "running" : state.running,
        });
      }
    };
    const unsubscribe = subscribeAgyState(state, send);
    send("meta", { session: state.session });
    send("snapshot", snapshotAgyState(state));
    if (state.warning) send("warning", { message: state.warning });
    const stopSwarm = startAgySwarmStream({
      userId: context.userId,
      host: context.host,
      conversationId: state.conversationId,
      send: (event, data) => send(event, data),
    });
    req.on("close", () => {
      stopSwarm();
      unsubscribe();
    });
  },
);

agyRouter.post(
  "/:id/agy/conversations/:cid/messages",
  requireUser,
  async (req: Request, res: Response) => {
    const context = contextOf(req, res);
    if (!context?.host) return;
    const signal = requestAbortSignal(res);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const text = String(body.text ?? "");
    const resolvedAttachments = await resolveSessionAttachments(body, context.userId, context.host, { allowRemoteImageUrl: false });
    if (resolvedAttachments.error) { res.status(resolvedAttachments.error.status).json({ error: resolvedAttachments.error.error, code: resolvedAttachments.error.code }); return; }
    const cid = String(req.params.cid);
    const acpInitial = acpSessionFor(context.userId, context.host.id, cid);
    const agyCwd = (typeof body.cwd === "string" && body.cwd.trim()) || acpInitial?.cwd || cachedSession(context.host.id, `agy:${cid}`)?.session.cwd || null;
    let outboundText = text;
    try {
      const clampForAgyAgent = hostSupportsAgy(context.host) && context.host.config.kind !== "local" && !acpInitial;
      const injected = await resolveOutboundMentionContext({ userId: context.userId, host: context.host, cwd: agyCwd, body, userText: text, clampForAgyAgent });
      outboundText = injected.textWithContext;
    } catch (error) {
      if (error instanceof MentionRequestError) { res.status(error.status).json({ error: error.message, code: error.code, capability: "citation_context" }); return; }
      throw error;
    }
    try {
      let acp = acpInitial;
      if (
        !acp &&
        hostSupportsAcp(context.host) &&
        (resolvedAttachments.images.length > 0 || context.host.config.kind === "ssh")
      ) {
        acp = await ensureAcpSessionForMessage({
          userId: context.userId,
          host: context.host,
          cid,
          bodyCwd: typeof body.cwd === "string" ? body.cwd : null,
          requireImageInput: resolvedAttachments.images.length > 0,
        });
      }
      if (acp) {
        let preparedImages: PreparedImagePayload[] = [];
        if (resolvedAttachments.images.length > 0) {
          preparedImages = await prepareImagePayloads(
            context.host,
            resolvedAttachments.images,
            "agy",
            {},
            signal,
          );
        }
        if (context.host.config.kind === "local") {
          captureTurnCheckpointSafe({
            cwd: acp.cwd,
            sessionId: `agy:${cid}`,
            label: checkpointLabelFromText(text),
          });
        }
        const defaults = sessionRuntimeDefaults(context.userId, context.host.id, `agy:${cid}`);
        await syncAcpPromptConfig(context.userId, context.host.id, cid, {
          model: typeof body.model === "string" ? body.model : defaults?.model ?? null,
          effort: typeof body.effort === "string" ? body.effort : typeof body.reasoningEffort === "string" ? body.reasoningEffort : defaults?.effort ?? null,
          mode: typeof body.mode === "string" ? body.mode : typeof body.permissionMode === "string" ? body.permissionMode : defaults?.mode ?? null,
        }, setAcpConfigOption);
        res.json(
          await startAcpPrompt(context.userId, context.host.id, cid, outboundText, {
            images: preparedImages.map((image) => ({
              mimeType: image.mimeType,
              data: image.base64,
              media: image.media,
            })),
          }),
        );
        return;
      }
      if (!hostSupportsAgy(context.host)) {
        if (context.host.config.kind === "local") {
          if (resolvedAttachments.images.length > 0) {
            res.status(409).json({
              error: "Native AGY resume does not accept image attachments; use an ACP session",
              code: "image_input_unsupported",
            });
            return;
          }
          const bodyCwd = typeof body.cwd === "string" ? body.cwd : null;
          captureTurnCheckpointSafe({
            cwd: bodyCwd,
            sessionId: `agy:${cid}`,
            label: checkpointLabelFromText(text),
          });
          const defaults = sessionRuntimeDefaults(
            context.userId,
            context.host.id,
            `agy:${cid}`,
          );
          const result = await sendLocalAgyResumeMessage({
            userId: context.userId,
            host: context.host,
            conversationId: cid,
            text: outboundText,
            images: resolvedAttachments.images,
            model:
              typeof body.model === "string"
                ? body.model
                : defaults?.model ?? null,
            effort:
              typeof body.effort === "string"
                ? body.effort
                : typeof body.reasoningEffort === "string"
                  ? body.reasoningEffort
                  : defaults?.effort ?? null,
            mode:
              typeof body.mode === "string"
                ? body.mode
                : typeof body.permissionMode === "string"
                  ? body.permissionMode
                  : defaults?.mode ?? null,
          });
          res.json(result);
          return;
        }
        res.status(404).json({ error: "AGY conversation not found", code: "not_found" });
        return;
      }
      if (resolvedAttachments.images.length > 0) {
        res.status(409).json({
          error: "AGY agent transport does not accept image attachments",
          code: "image_input_unsupported",
        });
        return;
      }
      const bareId = bareAgyId(cid);
      const result = await sendAgyMessage(
        context.userId,
        context.host,
        cid,
        outboundText,
      );
      recordSpeedEvent({ userId: context.userId, hostId: context.host.id, hostName: context.host.config.name, provider: "agy", sessionId: `agy:${bareId}`, active: true });
      res.json(result);
    } catch (error) {
      if (error instanceof AcpProviderError || error instanceof ImageAttachmentError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      if (error instanceof LocalAgyResumeError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      const message = (error as Error).message;
      res.status(/still answering/i.test(message) ? 409 : 502).json({ error: message });
    }
  },
);

agyRouter.post(
  "/:id/agy/conversations/:cid/interrupt",
  requireUser,
  async (req: Request, res: Response) => {
    const context = contextOf(req, res);
    if (!context?.host) return;
    try {
      const cid = String(req.params.cid);
      if (acpSessionFor(context.userId, context.host.id, cid)) {
        res.json(cancelAcpPrompt(context.userId, context.host.id, cid));
        return;
      }
      if (!hostSupportsAgy(context.host)) {
        if (context.host.config.kind === "local") {
          res.json(interruptLocalAgyResume(cid));
          return;
        }
        res.status(404).json({ error: "AGY conversation not found", code: "not_found" });
        return;
      }
      const bareId = bareAgyId(cid);
      const result = await interruptAgyConversation(
        context.userId,
        context.host,
        cid,
      );
      recordSpeedEvent({ userId: context.userId, hostId: context.host.id, hostName: context.host.config.name, provider: "agy", sessionId: `agy:${bareId}`, active: false });
      void notifySessionUsageChanged({ userId: context.userId, hostId: context.host.id, provider: "agy", sessionId: `agy:${bareId}` });
      res.json(result);
    } catch (error) {
      res.status(502).json({ error: (error as Error).message });
    }
  },
);

registerAgyConfigRoute(agyRouter, contextOf);
