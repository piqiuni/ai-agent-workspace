import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  getUserVoiceDuplexSettingsPublic,
  setUserVoiceDuplexSettings,
} from "./duplexConfig.js";
import { synthesizeVoiceSpeech } from "./tts.js";
import { VoiceError, type VoiceTtsBackend, type VoiceTtsFormat } from "./types.js";

export const voiceDuplexRouter = express.Router();
voiceDuplexRouter.use(requireUser);

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function sendVoiceError(res: Response, error: unknown): void {
  if (error instanceof VoiceError) {
    const payload: Record<string, unknown> = {
      error: error.message,
      code: error.code,
    };
    if (error.fallbackRecommended !== undefined) {
      payload.fallbackRecommended = error.fallbackRecommended;
    }
    res.status(error.status).json(payload);
    return;
  }
  res.status(502).json({
    error: error instanceof Error ? error.message : "Voice request failed",
    code: "voice_error",
  });
}

voiceDuplexRouter.get("/duplex-settings", (req, res) => {
  try {
    res.json({ settings: getUserVoiceDuplexSettingsPublic(userIdOf(req)) });
  } catch (error) {
    sendVoiceError(res, error);
  }
});

voiceDuplexRouter.put("/duplex-settings", (req, res) => {
  try {
    const settings = setUserVoiceDuplexSettings(userIdOf(req), req.body);
    res.json({ settings });
  } catch (error) {
    sendVoiceError(res, error);
  }
});

voiceDuplexRouter.post("/tts", async (req, res) => {
  const abortController = new AbortController();
  const handleClose = () => {
    if (!res.writableEnded) abortController.abort();
  };
  res.on("close", handleClose);
  try {
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const result = await synthesizeVoiceSpeech(
      userIdOf(req),
      {
        text: typeof body.text === "string" ? body.text : "",
        language: typeof body.language === "string" ? body.language : undefined,
        voice: typeof body.voice === "string" ? body.voice : undefined,
        speed: typeof body.speed === "number" ? body.speed : undefined,
        format: typeof body.format === "string" ? (body.format as VoiceTtsFormat) : undefined,
        backend: typeof body.backend === "string" ? (body.backend as VoiceTtsBackend) : undefined,
      },
      { signal: abortController.signal },
    );
    res.json(result);
  } catch (error) {
    if (!res.headersSent) {
      sendVoiceError(res, error);
    }
  } finally {
    res.off("close", handleClose);
  }
});
