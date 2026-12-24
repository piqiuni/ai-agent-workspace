import express, { type NextFunction, type Request, type Response, type Router } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { csrfProtection } from "../csrf.js";
import { handleMcpJsonRpcPayload, jsonRpcError } from "./protocol.js";
import {
  createTokenForUser,
  deleteTokenForUser,
  extractBearerToken,
  listTokensForUser,
  McpTokenStoreError,
  revokeTokenForUser,
  updateTokenForUser,
  verifyBearerToken,
} from "./tokenStore.js";
import { createDefaultExternalMcpBackend } from "./tools.js";
import {
  EXTERNAL_MCP_MAX_BODY_BYTES,
  EXTERNAL_MCP_SCOPES,
  JSON_RPC_ERRORS,
  type ExternalMcpBackend,
} from "./types.js";

export function isExternalMcpEnabled(envMap: NodeJS.ProcessEnv = process.env): boolean {
  const raw = envMap.SOVREL_EXTERNAL_MCP_ENABLED;
  if (raw === undefined || raw.trim() === "") return true;
  return !/^(0|false|no|off)$/i.test(raw.trim());
}

export interface ExternalMcpRouterOptions {
  backend?: ExternalMcpBackend;
  enabled?: () => boolean;
  now?: () => number;
}

function rejectUnauthorized(res: Response, message = "valid external MCP Bearer token required"): void {
  res
    .status(401)
    .setHeader("WWW-Authenticate", 'Bearer realm="sovrel-mcp"')
    .setHeader("Cache-Control", "no-store")
    .json({ error: message, code: "unauthenticated" });
}

function bodyExceedsLimit(req: Request, maxBytes: number): boolean {
  const rawLength = Number(req.headers["content-length"] ?? "");
  if (Number.isFinite(rawLength) && rawLength > maxBytes) return true;
  if (req.body === undefined) return false;
  try {
    return Buffer.byteLength(JSON.stringify(req.body), "utf8") > maxBytes;
  } catch {
    return true;
  }
}

export function createExternalMcpRouter(options: ExternalMcpRouterOptions = {}): Router {
  const router = express.Router();
  const backend = options.backend ?? createDefaultExternalMcpBackend();
  const enabled = options.enabled ?? (() => isExternalMcpEnabled());
  const now = options.now ?? (() => Date.now());

  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    next();
  });

  router.use(express.json({ limit: EXTERNAL_MCP_MAX_BODY_BYTES }));

  // Translate JSON parse failures on standalone mounts into JSON-RPC -32700.
  router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    const err = error as { type?: string; status?: number };
    if (err?.type === "entity.too.large" || err?.status === 413) {
      res.status(413).json({
        error: "MCP request payload exceeds maximum size",
        code: "payload_too_large",
      });
      return;
    }
    if (err?.type === "entity.parse.failed" || error instanceof SyntaxError) {
      res.status(400).json(jsonRpcError(null, JSON_RPC_ERRORS.parseError, "Invalid JSON payload"));
      return;
    }
    next(error);
  });

  router.all("/", (req: Request, res: Response, next: NextFunction) => {
    if (req.method === "POST") {
      next();
      return;
    }
    res
      .status(405)
      .setHeader("Allow", "POST")
      .json({ error: "method not allowed", code: "method_not_allowed" });
  });

  router.post("/", async (req: Request, res: Response) => {
    if (!enabled()) {
      res.status(503).json({
        error: "external MCP endpoint is disabled",
        code: "external_mcp_disabled",
      });
      return;
    }
    if (
      req.query &&
      Object.prototype.hasOwnProperty.call(req.query, "token")
    ) {
      rejectUnauthorized(res, "query-string tokens are rejected; use Authorization: Bearer");
      return;
    }
    const rawBearer = extractBearerToken(
      typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
    );
    if (!rawBearer) {
      rejectUnauthorized(res);
      return;
    }
    const verified = verifyBearerToken(rawBearer, now());
    if (!verified) {
      rejectUnauthorized(res);
      return;
    }
    if (bodyExceedsLimit(req, EXTERNAL_MCP_MAX_BODY_BYTES)) {
      res.status(413).json({
        error: "MCP request payload exceeds maximum size",
        code: "payload_too_large",
      });
      return;
    }

    const outcome = await handleMcpJsonRpcPayload(req.body, {
      token: verified,
      backend,
    });
    if (outcome.kind === "notification") {
      res.status(202).end();
      return;
    }
    res.status(200).json(outcome.body);
  });

  return router;
}

export interface McpTokensRouterOptions {
  enabled?: () => boolean;
  now?: () => number;
}

function handleTokenError(error: unknown, res: Response): void {
  if (error instanceof McpTokenStoreError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(500).json({ error: "token operation failed", code: "internal_error" });
}

export function createMcpTokensRouter(options: McpTokensRouterOptions = {}): Router {
  const router = express.Router();
  const enabled = options.enabled ?? (() => isExternalMcpEnabled());
  const now = options.now ?? (() => Date.now());

  router.use(csrfProtection);
  router.use(requireUser);
  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.get("/", (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    res.json({
      enabled: enabled(),
      endpointPath: "/api/mcp/external",
      availableScopes: EXTERNAL_MCP_SCOPES,
      tokens: listTokensForUser(user.id, now()),
    });
  });

  router.post("/", (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const created = createTokenForUser(
        user.id,
        {
          name: body.name,
          scopes: body.scopes,
          expiresInDays: body.expiresInDays,
        },
        now(),
      );
      res.status(201).json(created);
    } catch (error) {
      handleTokenError(error, res);
    }
  });

  router.patch("/:id", (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const updated = updateTokenForUser(
        user.id,
        String(req.params.id),
        {
          ...(Object.prototype.hasOwnProperty.call(body, "name") ? { name: body.name } : {}),
          ...(Object.prototype.hasOwnProperty.call(body, "scopes") ? { scopes: body.scopes } : {}),
        },
        now(),
      );
      if (!updated) {
        res.status(404).json({ error: "token not found", code: "not_found" });
        return;
      }
      res.json({ token: updated });
    } catch (error) {
      handleTokenError(error, res);
    }
  });

  router.post("/:id/revoke", (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const revoked = revokeTokenForUser(user.id, String(req.params.id), now());
    if (!revoked) {
      res.status(404).json({ error: "token not found", code: "not_found" });
      return;
    }
    res.json({ token: revoked });
  });

  router.delete("/:id", (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const id = String(req.params.id);
    if (!deleteTokenForUser(user.id, id)) {
      res.status(404).json({ error: "token not found", code: "not_found" });
      return;
    }
    res.json({ ok: true, id });
  });

  return router;
}
