import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  getUserVoiceSettingsPublic,
  probeLocalVoiceCli,
  setUserVoiceSettings,
  transcribeVoiceAudio,
  VoiceSttError,
} from "../voiceStt.js";

export const voiceSettingsRouter = express.Router();
voiceSettingsRouter.use(requireUser);

export const voiceRouter = express.Router();
voiceRouter.use(requireUser);

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof VoiceSttError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(502).json({
    error: error instanceof Error ? error.message : "Voice transcription failed",
    code: "voice_error",
  });
}

voiceSettingsRouter.get("/voice", (req, res) => {
  res.json({ settings: getUserVoiceSettingsPublic(userIdOf(req)) });
});

voiceSettingsRouter.put("/voice", (req, res) => {
  try {
    const settings = setUserVoiceSettings(userIdOf(req), req.body);
    res.json({ settings });
  } catch (error) {
    sendError(res, error);
  }
});

voiceRouter.get("/probe", (req, res) => {
  const current = getUserVoiceSettingsPublic(userIdOf(req));
  const localCliPath =
    typeof req.query.localCliPath === "string" ? req.query.localCliPath : current.localCliPath;
  const localModelPath =
    typeof req.query.localModelPath === "string"
      ? req.query.localModelPath
      : current.localModelPath;
  res.json({ probe: probeLocalVoiceCli({ localCliPath, localModelPath }) });
});

voiceRouter.post("/transcribe", async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await transcribeVoiceAudio(userIdOf(req), {
      audioBase64: typeof body.audioBase64 === "string" ? body.audioBase64 : "",
      mimeType: typeof body.mimeType === "string" ? body.mimeType : undefined,
      language: typeof body.language === "string" ? body.language : undefined,
    });
    res.json(result);
  } catch (error) {
    sendError(res, error);
  }
});
