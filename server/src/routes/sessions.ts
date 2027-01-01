import express, { type Request, type Response } from "express";
import { requireUser } from "../auth.js";
import { sessionListRouter, invalidateSessionListCache } from "./sessions/list.js";
import { sessionStateRouter } from "./sessions/state.js";
import { sessionStreamRouter } from "./sessions/stream.js";
import { hasClaudeSessionInputHandler, sessionInputRouter } from "./sessions/input.js";
import { sessionProjectionRouter } from "../sessionProjection/router.js";

export const sessionsRouter = express.Router();

sessionsRouter.use("/:id/sessions/:sid", requireUser, (req: Request, res: Response, next) => {
  const sid = String(req.params.sid);
  if (sid.startsWith("paseo:")) {
    const remainder = req.url.split("?")[0];
    const transcriptRead = req.method === "GET" && (remainder === "" || remainder === "/");
    const streamRead = req.method === "GET" && remainder === "/stream";
    if (transcriptRead || streamRead) {
      next();
      return;
    }
    res.status(409).json({
      error: "Paseo sessions are read-only mirrors",
      code: "conflict",
    });
    return;
  }
  if (!sid.startsWith("claude:")) {
    next();
    return;
  }
  const remainder = req.url.split("?")[0];
  const transcriptRead = req.method === "GET" && (remainder === "" || remainder === "/");
  const streamRead = req.method === "GET" && remainder === "/stream";
  const nativeTerminal = remainder === "/terminal" &&
    (req.method === "POST" || req.method === "DELETE");
  const claudeInput =
    hasClaudeSessionInputHandler() &&
    req.method === "POST" &&
    (remainder === "/messages" || remainder === "/interrupt");
  if (transcriptRead || streamRead || nativeTerminal || claudeInput) {
    next();
    return;
  }
  res.status(409).json({
    error: "Claude Code sessions only support transcript reads and the native terminal",
    code: "conflict",
  });
});

sessionsRouter.use(sessionListRouter);
sessionsRouter.use(sessionStateRouter);
sessionsRouter.use(sessionStreamRouter);
sessionsRouter.use(sessionProjectionRouter);
sessionsRouter.use(sessionInputRouter);

export { invalidateSessionListCache };
