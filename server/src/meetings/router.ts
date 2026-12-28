import fs from "node:fs";
import express, { type Request, type Response } from "express";
import {
  resolveRelayStationCredential,
  type RelayStationsOptions,
} from "../accounts/relayStations.js";
import { ProviderAccountError } from "../accounts/types.js";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { env } from "../env.js";
import {
  analyzeMeetingTranscript,
  buildPromoteToPlanPayload,
  exportMeetingMarkdown,
  safeMarkdownFilename,
} from "./analyzer.js";
import {
  abortChunkUpload,
  completeChunkUpload,
  getUploadStatus,
  initChunkUpload,
  writeUploadChunk,
} from "./chunkUpload.js";
import {
  assertSafeProviderBaseUrl,
  probeLocalDiarizationCli,
  runDiarizationAdapter,
  type MeetingDnsLookupFn,
} from "./diarizationAdapters.js";
import { redactMeetingSecret } from "./crypto.js";
import {
  applyMeetingApiKeyUpdate,
  createMeeting,
  deleteMeetingHard,
  ensureMeetingsSchema,
  getMeetingDetail,
  getMeetingInternal,
  getMeetingsSettingsStored,
  listMeetingSegments,
  listMeetingSummaries,
  normalizeMeetingProviderAccountId,
  renameMeetingSpeaker,
  resolveMeetingStorageFile,
  saveMeetingAnalysis,
  saveMeetingsSettings,
  saveMeetingTranscript,
  setMeetingStatus,
  toPublicMeetingsSettings,
  updateMeetingMeta,
} from "./store.js";
import {
  isMeetingProviderId,
  MEETING_PROVIDERS,
  MeetingError,
  parseByteRange,
  type MeetingProviderId,
  type MeetingProviderSettingsStored,
} from "./types.js";

export interface MeetingsRouterDeps {
  dataDir?: string;
  masterSecret?: Buffer;
  relayOptions?: RelayStationsOptions;
  fetchImpl?: typeof fetch;
  lookupFn?: MeetingDnsLookupFn;
  envPath?: string;
  maxAudioBytes?: number;
}

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof MeetingError) {
    res.status(error.status).json({
      error: redactMeetingSecret(error.message),
      code: error.code,
      ...(error.details ?? {}),
    });
    return;
  }
  res.status(500).json({
    error: "Meetings request failed",
    code: "meetings_internal_error",
  });
}

function safeDownloadFilename(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]+/g, "-").slice(-80);
  return cleaned || "meeting-audio";
}

function applyProviderPatch(
  userId: string,
  id: MeetingProviderId,
  currentEntry: MeetingProviderSettingsStored,
  patch: Record<string, unknown>,
  deps: MeetingsRouterDeps,
): MeetingProviderSettingsStored {
  const nextProviderAccountId =
    patch.providerAccountId !== undefined
      ? normalizeMeetingProviderAccountId(patch.providerAccountId)
      : (currentEntry.providerAccountId ?? null);

  if (id === "local-cli" && nextProviderAccountId) {
    throw new MeetingError(
      400,
      "invalid_provider_account",
      "Local CLI provider cannot link a cloud provider account",
    );
  }

  const hasManualKey = typeof patch.apiKey === "string" && patch.apiKey.trim().length > 0;
  if (nextProviderAccountId && hasManualKey) {
    throw new MeetingError(
      400,
      "invalid_request",
      "Cannot combine providerAccountId with a manual API key",
    );
  }

  const model =
    typeof patch.model === "string" ? patch.model.trim().slice(0, 128) : currentEntry.model;

  if (nextProviderAccountId) {
    let resolved;
    try {
      resolved = resolveRelayStationCredential(nextProviderAccountId, {
        ...deps.relayOptions,
        userId,
        requiredScope: "audio",
      });
    } catch (error) {
      if (error instanceof ProviderAccountError) {
        throw new MeetingError(error.status, error.code, error.message);
      }
      throw error;
    }
    const candidateBaseUrl =
      patch.apiBaseUrl !== undefined
        ? assertSafeProviderBaseUrl(String(patch.apiBaseUrl ?? ""))
        : assertSafeProviderBaseUrl(resolved.station.codexUrl);
    if (new URL(candidateBaseUrl).origin !== new URL(resolved.station.baseUrl).origin) {
      throw new MeetingError(
        400,
        "origin_mismatch",
        "apiBaseUrl origin must match the linked provider account origin",
      );
    }
    return {
      apiBaseUrl: candidateBaseUrl,
      model,
      apiKeyEnc: null,
      apiKeyHint: null,
      providerAccountId: nextProviderAccountId,
    };
  }

  let apiBaseUrl = currentEntry.apiBaseUrl;
  if (patch.apiBaseUrl !== undefined && id !== "local-cli") {
    apiBaseUrl = assertSafeProviderBaseUrl(String(patch.apiBaseUrl ?? ""));
  }
  return applyMeetingApiKeyUpdate(
    { ...currentEntry, apiBaseUrl, model, providerAccountId: null },
    { apiKey: patch.apiKey, clearApiKey: patch.clearApiKey },
    deps.masterSecret,
  );
}

function updateSettingsFromBody(
  userId: string,
  body: unknown,
  deps: MeetingsRouterDeps,
) {
  const obj = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const current = getMeetingsSettingsStored(userId);
  let activeProvider = current.activeProvider;
  if (obj.activeProvider !== undefined) {
    if (!isMeetingProviderId(obj.activeProvider)) {
      throw new MeetingError(400, "invalid_provider", "Unsupported meeting diarization provider");
    }
    activeProvider = obj.activeProvider;
  }

  const nextProviders = { ...current.providers };
  const providersPatch =
    obj.providers && typeof obj.providers === "object" && !Array.isArray(obj.providers)
      ? (obj.providers as Record<string, unknown>)
      : {};

  for (const id of MEETING_PROVIDERS) {
    const rawEntry = providersPatch[id];
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    nextProviders[id] = applyProviderPatch(
      userId,
      id,
      nextProviders[id],
      rawEntry as Record<string, unknown>,
      deps,
    );
  }

  if (typeof obj.provider === "string" && isMeetingProviderId(obj.provider)) {
    nextProviders[obj.provider] = applyProviderPatch(
      userId,
      obj.provider,
      nextProviders[obj.provider],
      obj,
      deps,
    );
  }

  const language =
    typeof obj.language === "string" && obj.language.trim()
      ? obj.language.trim().slice(0, 32)
      : current.language;
  const localCliPath =
    typeof obj.localCliPath === "string"
      ? obj.localCliPath.trim().slice(0, 512)
      : current.localCliPath;
  const localModelPath =
    typeof obj.localModelPath === "string"
      ? obj.localModelPath.trim().slice(0, 512)
      : current.localModelPath;

  return saveMeetingsSettings(userId, {
    activeProvider,
    language,
    providers: nextProviders,
    localCliPath,
    localModelPath,
    updatedAt: Date.now(),
  });
}

export function createMeetingsRouter(deps: MeetingsRouterDeps = {}): express.Router {
  ensureMeetingsSchema();
  const router = express.Router();
  router.use(requireUser);
  const dataDir = deps.dataDir ?? env.dataDir;

  router.get("/settings", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const settings = toPublicMeetingsSettings(getMeetingsSettingsStored(userIdOf(req)));
      res.json({ settings });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.put("/settings", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const settings = updateSettingsFromBody(userIdOf(req), req.body, deps);
      res.json({ settings });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/probe-local", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const stored = getMeetingsSettingsStored(userIdOf(req));
      const probe = probeLocalDiarizationCli({
        localCliPath: typeof req.query.cliPath === "string" ? req.query.cliPath : stored.localCliPath,
        localModelPath: typeof req.query.modelPath === "string" ? req.query.modelPath : stored.localModelPath,
        envPath: deps.envPath,
      });
      res.json({ probe });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      res.json({ meetings: listMeetingSummaries(userIdOf(req)) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const meeting = createMeeting(userIdOf(req), (req.body ?? {}) as Record<string, unknown>);
      res.status(201).json({ meeting });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/:id", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const meeting = getMeetingDetail(userIdOf(req), String(req.params.id));
      if (!meeting) {
        res.status(404).json({ error: "Meeting not found", code: "meeting_not_found" });
        return;
      }
      res.json({ meeting });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.patch("/:id", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const meeting = updateMeetingMeta(
        userIdOf(req),
        String(req.params.id),
        (req.body ?? {}) as Record<string, unknown>,
      );
      res.json({ meeting });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/:id/upload/init", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const upload = initChunkUpload(
        userIdOf(req),
        String(req.params.id),
        (req.body ?? {}) as Record<string, unknown>,
        { dataDir, maxAudioBytes: deps.maxAudioBytes },
      );
      res.status(201).json({ upload });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/:id/upload/:uploadId", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const upload = getUploadStatus(
        userIdOf(req),
        String(req.params.id),
        String(req.params.uploadId),
      );
      res.json({ upload });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.put("/:id/upload/:uploadId/chunks/:index", async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const rawSha = req.headers["x-chunk-sha256"];
      const expectedChunkSha256 = typeof rawSha === "string" ? rawSha : null;
      const source = Buffer.isBuffer(req.body) ? req.body : req;
      const upload = await writeUploadChunk(
        userIdOf(req),
        String(req.params.id),
        String(req.params.uploadId),
        String(req.params.index),
        source,
        { dataDir, expectedChunkSha256, maxAudioBytes: deps.maxAudioBytes },
      );
      res.json({ upload });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/:id/upload/:uploadId/complete", async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const meeting = await completeChunkUpload(
        userIdOf(req),
        String(req.params.id),
        String(req.params.uploadId),
        { dataDir, maxAudioBytes: deps.maxAudioBytes },
      );
      res.json({ meeting });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.delete("/:id/upload/:uploadId", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      res.json(
        abortChunkUpload(
          userIdOf(req),
          String(req.params.id),
          String(req.params.uploadId),
          { dataDir },
        ),
      );
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/:id/audio", (req: Request, res: Response) => {
    try {
      const userId = userIdOf(req);
      const internal = getMeetingInternal(userId, String(req.params.id));
      if (!internal || !internal.audioRelPath) {
        res.status(404).json({ error: "Meeting audio not found", code: "audio_not_found" });
        return;
      }
      const audioPath = resolveMeetingStorageFile(userId, internal.audioRelPath, dataDir);
      if (!fs.existsSync(audioPath)) {
        res.status(404).json({ error: "Meeting audio file missing", code: "audio_not_found" });
        return;
      }
      const stat = fs.statSync(audioPath);
      const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
      const parsed = parseByteRange(rangeHeader, stat.size);

      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Content-Type", internal.summary.mimeType || "application/octet-stream");
      res.setHeader(
        "Content-Disposition",
        `inline; filename="${safeDownloadFilename(internal.summary.filename || "meeting-audio")}"`,
      );

      if (parsed && !parsed.ok) {
        res.status(416);
        res.setHeader("Content-Range", `bytes */${stat.size}`);
        res.end();
        return;
      }

      if (parsed && parsed.ok) {
        res.status(206);
        res.setHeader("Content-Range", `bytes ${parsed.start}-${parsed.end}/${stat.size}`);
        res.setHeader("Content-Length", String(parsed.end - parsed.start + 1));
        const stream = fs.createReadStream(audioPath, { start: parsed.start, end: parsed.end });
        stream.on("error", () => { if (!res.destroyed) res.destroy(); });
        stream.pipe(res);
        return;
      }

      res.status(200);
      res.setHeader("Content-Length", String(stat.size));
      const stream = fs.createReadStream(audioPath);
      stream.on("error", () => { if (!res.destroyed) res.destroy(); });
      stream.pipe(res);
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/:id/transcribe", async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const userId = userIdOf(req);
    const meetingId = String(req.params.id);
    try {
      const internal = getMeetingInternal(userId, meetingId);
      if (!internal) throw new MeetingError(404, "meeting_not_found", "Meeting not found");
      if (!internal.audioRelPath || !internal.summary.mimeType) {
        throw new MeetingError(400, "audio_missing", "Upload meeting audio before transcribing");
      }
      const settings = getMeetingsSettingsStored(userId);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const provider: MeetingProviderId = isMeetingProviderId(body.provider)
        ? body.provider
        : settings.activeProvider;
      const language =
        typeof body.language === "string" && body.language.trim()
          ? body.language.trim().slice(0, 32)
          : internal.summary.language || settings.language;

      const audioPath = resolveMeetingStorageFile(userId, internal.audioRelPath, dataDir);
      setMeetingStatus(userId, meetingId, { status: "transcribing", provider });

      const result = await runDiarizationAdapter(
        provider,
        settings,
        audioPath,
        internal.summary.mimeType,
        language,
        {
          userId,
          relayOptions: deps.relayOptions,
          fetchImpl: deps.fetchImpl,
          lookupFn: deps.lookupFn,
          masterSecret: deps.masterSecret,
          envPath: deps.envPath,
        },
      );
      const meeting = saveMeetingTranscript(userId, meetingId, {
        provider,
        durationMs: result.durationMs,
        speakers: result.speakers,
        segments: result.segments,
      });
      res.json({ meeting });
    } catch (error) {
      const code = error instanceof MeetingError ? error.code : "transcribe_failed";
      const message = error instanceof Error ? redactMeetingSecret(error.message) : "Transcription failed";
      if (getMeetingInternal(userId, meetingId)) {
        setMeetingStatus(userId, meetingId, { status: "error", errorCode: code, errorMessage: message });
      }
      sendError(res, error);
    }
  });

  router.patch("/:id/speakers/:speakerId", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const meeting = renameMeetingSpeaker(
        userIdOf(req),
        String(req.params.id),
        String(req.params.speakerId),
        body.label,
      );
      res.json({ meeting });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/:id/analyze", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const userId = userIdOf(req);
      const meetingId = String(req.params.id);
      const internal = getMeetingInternal(userId, meetingId);
      if (!internal) throw new MeetingError(404, "meeting_not_found", "Meeting not found");
      const segments = listMeetingSegments(userId, meetingId);
      const analysis = analyzeMeetingTranscript(internal.summary, segments, internal.speakers);
      const meeting = saveMeetingAnalysis(userId, meetingId, analysis);
      res.json({ meeting, analysis });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/:id/export/markdown", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const userId = userIdOf(req);
      const meetingId = String(req.params.id);
      const internal = getMeetingInternal(userId, meetingId);
      if (!internal) throw new MeetingError(404, "meeting_not_found", "Meeting not found");
      const segments = listMeetingSegments(userId, meetingId);
      const markdown = exportMeetingMarkdown(
        internal.summary,
        segments,
        internal.speakers,
        internal.analysis,
      );
      const filename = safeMarkdownFilename(internal.summary.title);
      if (req.query.download === "1" || req.query.download === "true") {
        res.setHeader("Content-Type", "text/markdown; charset=utf-8");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
        res.send(markdown);
        return;
      }
      res.json({ filename, markdown });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/:id/promote-to-plan", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const userId = userIdOf(req);
      const meetingId = String(req.params.id);
      const internal = getMeetingInternal(userId, meetingId);
      if (!internal) throw new MeetingError(404, "meeting_not_found", "Meeting not found");
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (body.confirmed !== true) {
        throw new MeetingError(
          400,
          "confirmation_required",
          "Promoting a meeting action item to Project Plan requires explicit human confirmation",
        );
      }
      const actionItemId = String(body.actionItemId ?? "").trim();
      const actionItem = internal.analysis?.actionItems.find((item) => item.id === actionItemId);
      if (!actionItem) {
        throw new MeetingError(404, "action_item_not_found", "Action item not found in meeting analysis");
      }
      const payload = buildPromoteToPlanPayload(internal.summary, actionItem, {
        confirmed: body.confirmed,
        projectId: typeof body.projectId === "string" ? body.projectId : null,
        mode: body.mode === "new" ? "new" : "inbox",
      });
      res.json({ payload });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.delete("/:id", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      res.json(deleteMeetingHard(userIdOf(req), String(req.params.id), dataDir));
    } catch (error) {
      sendError(res, error);
    }
  });

  return router;
}

export const meetingsRouter = createMeetingsRouter();
