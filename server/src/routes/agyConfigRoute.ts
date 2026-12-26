import type { Request, Response, Router } from "express";
import { requireUser } from "../auth.js";
import type { getHost } from "../db.js";
import {
  AcpProviderError,
  acpSessionFor,
  setAcpConfigOption,
} from "../providers/acp.js";

export type AgyContextResolver = (
  req: Request,
  res: Response,
) => { userId: string; host: ReturnType<typeof getHost> } | null;

export function registerAgyConfigRoute(
  router: Router,
  contextOf: AgyContextResolver,
): void {
  router.post(
    "/:id/agy/conversations/:cid/config",
    requireUser,
    async (req: Request, res: Response) => {
      const context = contextOf(req, res);
      if (!context?.host) return;
      const cid = String(req.params.cid);
      if (!acpSessionFor(context.userId, context.host.id, cid)) {
        res.status(404).json({ error: "AGY ACP conversation not found", code: "not_found" });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const configId = String(body.configId ?? "").trim();
      if (!configId) {
        res.status(400).json({ error: "configId is required", code: "validation_failed" });
        return;
      }
      if (typeof body.value !== "string" && typeof body.value !== "boolean") {
        res.status(400).json({ error: "value is invalid", code: "validation_failed" });
        return;
      }
      try {
        const configOptions = await setAcpConfigOption(
          context.userId,
          context.host.id,
          cid,
          configId,
          body.value,
        );
        res.json({ configOptions });
      } catch (error) {
        if (error instanceof AcpProviderError) {
          res.status(error.status).json({ error: error.message, code: error.code });
          return;
        }
        res.status(502).json({ error: (error as Error).message });
      }
    },
  );
}
