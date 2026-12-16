import express, { type Request, type Response } from "express";

import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { csrfProtection } from "../csrf.js";
import {
  applyNativeConfig,
  nativeBackups,
  previewNativeConfig,
  rollbackNativeConfig,
  viewNativeConfig,
  parseNativeProvider,
} from "../cliNativeConfigs/service.js";
import { CliNativeConfigError } from "../cliNativeConfigs/types.js";

export const cliNativeConfigsRouter = express.Router();

function fail(res: Response, error: unknown): void {
  if (error instanceof CliNativeConfigError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(502).json({ error: (error as Error).message, code: "upstream_failed" });
}

cliNativeConfigsRouter.get(
  "/:id/cli-config/:provider",
  requireUser,
  async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    res.setHeader("Cache-Control", "no-store");
    try {
      res.json(await viewNativeConfig(user.id, String(req.params.id), req.params.provider));
    } catch (error) {
      fail(res, error);
    }
  },
);

cliNativeConfigsRouter.post(
  "/:id/cli-config/:provider/preview",
  requireUser,
  csrfProtection,
  async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    res.setHeader("Cache-Control", "no-store");
    try {
      const provider = parseNativeProvider(req.params.provider);
      const body = (req.body ?? {}) as Record<string, unknown>;
      res.json(
        await previewNativeConfig(user.id, String(req.params.id), provider, body.fields),
      );
    } catch (error) {
      fail(res, error);
    }
  },
);

cliNativeConfigsRouter.post(
  "/:id/cli-config/:provider/apply",
  requireUser,
  csrfProtection,
  async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    res.setHeader("Cache-Control", "no-store");
    try {
      const provider = parseNativeProvider(req.params.provider);
      const body = (req.body ?? {}) as Record<string, unknown>;
      res.json(
        await applyNativeConfig(
          user.id,
          String(req.params.id),
          provider,
          body.fields,
          body,
        ),
      );
    } catch (error) {
      fail(res, error);
    }
  },
);

cliNativeConfigsRouter.get(
  "/:id/cli-config/:provider/backups",
  requireUser,
  async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    res.setHeader("Cache-Control", "no-store");
    try {
      const provider = parseNativeProvider(req.params.provider);
      res.json(await nativeBackups(user.id, String(req.params.id), provider));
    } catch (error) {
      fail(res, error);
    }
  },
);

cliNativeConfigsRouter.post(
  "/:id/cli-config/:provider/rollback",
  requireUser,
  csrfProtection,
  async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    res.setHeader("Cache-Control", "no-store");
    try {
      const provider = parseNativeProvider(req.params.provider);
      res.json(
        await rollbackNativeConfig(
          user.id,
          String(req.params.id),
          provider,
          (req.body ?? {}) as Record<string, unknown>,
        ),
      );
    } catch (error) {
      fail(res, error);
    }
  },
);
