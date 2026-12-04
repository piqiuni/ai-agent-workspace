import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  collectCollabTimeline,
  CollabTimelineError,
  parseCollabTimelineQuery,
  type CollectCollabTimelineDeps,
} from "../plugins/collabTimeline.js";
import {
  discoverLocalPlugins,
  type DiscoverLocalPluginsOptions,
} from "../plugins/manifestDiscovery.js";

/**
 * ADR 0025: Strictly read-only authenticated endpoints for:
 *   - `GET /api/plugins` (declarative `sovrel-plugin-v1` manifest discovery)
 *   - `GET /api/collab/timeline` (read-only human-led multi-source timeline)
 *
 * Intentionally exposes ZERO write/install/broadcast/forward routes.
 */
export interface PluginsRouterDeps {
  discoverOptions?: DiscoverLocalPluginsOptions;
  timelineDeps?: CollectCollabTimelineDeps;
}

export function createPluginsRouter(deps: PluginsRouterDeps = {}): express.Router {
  const router = express.Router();

  router.get("/plugins", requireUser, (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const discovery = discoverLocalPlugins(deps.discoverOptions);
    res.json(discovery);
  });

  router.get("/collab/timeline", requireUser, async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    res.setHeader("Cache-Control", "no-store");
    try {
      const parsed = parseCollabTimelineQuery(req.query as Record<string, unknown>);
      const timeline = await collectCollabTimeline(user.id, parsed, deps.timelineDeps);
      res.json(timeline);
    } catch (error) {
      if (error instanceof CollabTimelineError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      res.status(500).json({
        error: "Unable to assemble collaboration timeline",
        code: "internal_error",
      });
    }
  });

  return router;
}

export const pluginsRouter = createPluginsRouter();
