import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { McpSkillsError } from "../mcpSkills/fsFence.js";
import {
  deleteMcpServer,
  isMcpSource,
  listMcpServers,
  upsertMcpServer,
  type UpsertMcpServerInput,
} from "../mcpSkills/mcpConfig.js";
import {
  deleteSkill,
  getSkill,
  isAllowedSkillSource,
  isSkillScope,
  listSkills,
  upsertSkill,
  type SkillScopeTarget,
  type UpsertSkillInput,
} from "../mcpSkills/skillsManager.js";

export const mcpSkillsRouter = express.Router();

mcpSkillsRouter.use(requireUser, (_req: Request, res: Response, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function queryString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function scopeTargetFromQuery(req: Request): SkillScopeTarget {
  return {
    workspaceId: queryString(req.query.workspaceId),
    workspacePath: queryString(req.query.workspacePath),
  };
}

function sendError(res: Response, error: unknown, fallback: string): void {
  if (error instanceof McpSkillsError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(500).json({ error: fallback, code: "internal_error" });
}

mcpSkillsRouter.get("/mcp", (req: Request, res: Response) => {
  try {
    res.json(listMcpServers(userIdOf(req), scopeTargetFromQuery(req)));
  } catch (error) {
    sendError(res, error, "failed to read MCP configuration");
  }
});

mcpSkillsRouter.put("/mcp/:source/:name", (req: Request, res: Response) => {
  const source = String(req.params.source ?? "");
  const name = String(req.params.name ?? "");
  if (!isMcpSource(source)) {
    res.status(400).json({ error: "source must be codex, claude, or agy", code: "validation_failed" });
    return;
  }
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    res.status(400).json({ error: "request body must be a JSON object", code: "validation_failed" });
    return;
  }
  try {
    const server = upsertMcpServer(source, name, req.body as UpsertMcpServerInput);
    res.json({ server });
  } catch (error) {
    sendError(res, error, "failed to update MCP server");
  }
});

mcpSkillsRouter.delete("/mcp/:source/:name", (req: Request, res: Response) => {
  const source = String(req.params.source ?? "");
  const name = String(req.params.name ?? "");
  if (!isMcpSource(source)) {
    res.status(400).json({ error: "source must be codex, claude, or agy", code: "validation_failed" });
    return;
  }
  try {
    res.json(deleteMcpServer(source, name));
  } catch (error) {
    sendError(res, error, "failed to delete MCP server");
  }
});

mcpSkillsRouter.get("/skills", (req: Request, res: Response) => {
  try {
    res.json(listSkills(userIdOf(req), scopeTargetFromQuery(req)));
  } catch (error) {
    sendError(res, error, "failed to list skills");
  }
});

mcpSkillsRouter.get("/skills/:scope/:source/:id", (req: Request, res: Response) => {
  const scope = String(req.params.scope ?? "");
  const source = String(req.params.source ?? "");
  const id = String(req.params.id ?? "");
  if (!isSkillScope(scope)) {
    res.status(400).json({ error: "scope must be global or project", code: "validation_failed" });
    return;
  }
  if (!isAllowedSkillSource(scope, source)) {
    res.status(400).json({ error: "unsupported skill source for scope", code: "validation_failed" });
    return;
  }
  try {
    const skill = getSkill(userIdOf(req), scope, source, id, scopeTargetFromQuery(req));
    res.json({ skill });
  } catch (error) {
    sendError(res, error, "failed to read skill");
  }
});

mcpSkillsRouter.put("/skills/:scope/:source/:id", (req: Request, res: Response) => {
  const scope = String(req.params.scope ?? "");
  const source = String(req.params.source ?? "");
  const id = String(req.params.id ?? "");
  if (!isSkillScope(scope)) {
    res.status(400).json({ error: "scope must be global or project", code: "validation_failed" });
    return;
  }
  if (!isAllowedSkillSource(scope, source)) {
    res.status(400).json({ error: "unsupported skill source for scope", code: "validation_failed" });
    return;
  }
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    res.status(400).json({ error: "request body must be a JSON object", code: "validation_failed" });
    return;
  }
  const body = req.body as UpsertSkillInput;
  const queryTarget = scopeTargetFromQuery(req);
  try {
    const skill = upsertSkill(userIdOf(req), scope, source, id, {
      content: body.content,
      enabled: body.enabled,
      workspaceId: queryString(body.workspaceId) ?? queryTarget.workspaceId,
      workspacePath: queryString(body.workspacePath) ?? queryTarget.workspacePath,
    });
    res.json({ skill });
  } catch (error) {
    sendError(res, error, "failed to save skill");
  }
});

mcpSkillsRouter.delete("/skills/:scope/:source/:id", (req: Request, res: Response) => {
  const scope = String(req.params.scope ?? "");
  const source = String(req.params.source ?? "");
  const id = String(req.params.id ?? "");
  if (!isSkillScope(scope)) {
    res.status(400).json({ error: "scope must be global or project", code: "validation_failed" });
    return;
  }
  if (!isAllowedSkillSource(scope, source)) {
    res.status(400).json({ error: "unsupported skill source for scope", code: "validation_failed" });
    return;
  }
  try {
    res.json(deleteSkill(userIdOf(req), scope, source, id, scopeTargetFromQuery(req)));
  } catch (error) {
    sendError(res, error, "failed to delete skill");
  }
});
