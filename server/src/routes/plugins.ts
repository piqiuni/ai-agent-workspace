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
import {
  PluginStoreError,
  deleteLocalPlugin,
  installLocalPlugin,
  validatePluginPayload,
  type PluginStoreOptions,
} from "../plugins/store.js";
import {
  buildPluginCreationPrompt,
} from "../plugins/creationPrompt.js";
import {
  installPluginFromControl,
  previewPluginInstall,
  pluginControlSnapshot,
  PluginControlError,
  readPluginEnablement,
  setPluginEnablement,
  PLUGIN_CONTROL_SCHEMA,
} from "../plugins/control.js";

/**
 * ADR 0025 & ADR 0027: Authenticated declarative plugin & read-only CollabRoom routes:
 *   - `GET /api/plugins` (discovery + static starter catalog)
 *   - `POST /api/plugins/validate` (pure in-memory dry-run validation)
 *   - `POST /api/plugins/install` (fenced atomic install of starter or local JSON manifest)
 *   - `DELETE /api/plugins/:id` (fenced symlink-safe uninstall)
 *   - `GET /api/collab/timeline` (read-only human-led multi-source timeline)
 *
 * All routes enforce `requireUser` + `Cache-Control: no-store`. All mutating routes
 * (`POST` / `DELETE`) are protected by the global `csrfProtection` middleware.
 */
export interface PluginsRouterDeps {
  discoverOptions?: DiscoverLocalPluginsOptions;
  storeOptions?: PluginStoreOptions;
  timelineDeps?: CollectCollabTimelineDeps;
}

const INSTALL_ENVELOPE_KEYS = new Set<string>(["catalogId", "manifest", "overwrite"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function createPluginsRouter(deps: PluginsRouterDeps = {}): express.Router {
  const router = express.Router();
  const storeOptions: PluginStoreOptions =
    deps.storeOptions ??
    (deps.discoverOptions?.dataDir ? { dataDir: deps.discoverOptions.dataDir } : {});
  const controlOptions = {
    discoverOptions: deps.discoverOptions,
    storeOptions,
  };

  router.get("/plugins", requireUser, (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const discovery = discoverLocalPlugins(deps.discoverOptions);
    res.json(discovery);
  });

  router.post("/plugins/validate", requireUser, (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    if (!isPlainObject(req.body)) {
      res.status(400).json({
        error: 'Request body must be a JSON object containing "manifest"',
        code: "invalid_request",
      });
      return;
    }
    const keys = Object.keys(req.body);
    if (
      !Object.prototype.hasOwnProperty.call(req.body, "manifest") ||
      req.body.manifest === undefined ||
      keys.some((key) => key !== "manifest")
    ) {
      res.status(400).json({
        error: 'Request body must contain only the "manifest" field',
        code: "invalid_request",
      });
      return;
    }
    const result = validatePluginPayload(req.body.manifest);
    res.status(200).json(result);
  });

  router.post("/plugins/install", requireUser, (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    if (!isPlainObject(req.body)) {
      res.status(400).json({
        error: "Request body must be a JSON object",
        code: "invalid_request",
      });
      return;
    }
    for (const key of Object.keys(req.body)) {
      if (!INSTALL_ENVELOPE_KEYS.has(key)) {
        res.status(400).json({
          error: "Request body contains an unsupported field",
          code: "invalid_request",
        });
        return;
      }
    }
    try {
      const installed = installLocalPlugin(
        {
          catalogId: req.body.catalogId as string | undefined,
          manifest: req.body.manifest,
          overwrite: req.body.overwrite as boolean | undefined,
        },
        storeOptions,
      );
      res.status(201).json(installed);
    } catch (error) {
      if (error instanceof PluginStoreError) {
        res.status(error.status).json({
          error: error.message,
          code: error.code,
          ...error.extra,
        });
        return;
      }
      res.status(500).json({
        error: "Unable to install plugin",
        code: "internal_error",
      });
    }
  });

  router.delete("/plugins/:id", requireUser, (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const removed = deleteLocalPlugin(String(req.params.id ?? ""), storeOptions);
      res.status(200).json(removed);
    } catch (error) {
      if (error instanceof PluginStoreError) {
        res.status(error.status).json({
          error: error.message,
          code: error.code,
          ...error.extra,
        });
        return;
      }
      res.status(500).json({
        error: "Unable to delete plugin",
        code: "internal_error",
      });
    }
  });

  router.get("/plugins/control", requireUser, (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const projectId = req.query.projectId;
    if (
      projectId !== undefined &&
      (typeof projectId !== "string" || !projectId || projectId.length > 200)
    ) {
      res.status(400).json({ error: "projectId is invalid", code: "validation_failed" });
      return;
    }
    try {
      const user = (req as AuthenticatedRequest).user!;
      res.json(pluginControlSnapshot(user.id, controlOptions, projectId as string | undefined));
    } catch (error) {
      if (error instanceof PluginControlError) {
        res.status(error.status).json({
          error: error.message,
          code: error.code,
          ...error.extra,
        });
        return;
      }
      res.status(500).json({ error: "Unable to read plugin controls", code: "internal_error" });
    }
  });

  router.get("/plugins/control/preferences", requireUser, (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const user = (req as AuthenticatedRequest).user!;
    res.json({
      schemaVersion: PLUGIN_CONTROL_SCHEMA,
      ...readPluginEnablement(user.id),
    });
  });

  router.get("/plugins/control/prompt", requireUser, (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const entrySlot = req.query.entrySlot;
    if (
      entrySlot !== undefined &&
      entrySlot !== "extensions" &&
      entrySlot !== "collab"
    ) {
      res.status(400).json({
        error: 'entrySlot must be "extensions" or "collab"',
        code: "validation_failed",
      });
      return;
    }
    res.json(buildPluginCreationPrompt({
      entrySlot: entrySlot as "extensions" | "collab" | undefined,
    }));
  });

  router.post("/plugins/control/preview-install", requireUser, (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    if (
      !isPlainObject(req.body) ||
      Object.keys(req.body).length !== 1 ||
      !Object.prototype.hasOwnProperty.call(req.body, "manifest")
    ) {
      res.status(400).json({
        error: 'Request body must contain only "manifest"',
        code: "invalid_request",
      });
      return;
    }
    res.json(previewPluginInstall(req.body.manifest, controlOptions));
  });

  router.post("/plugins/control/install", requireUser, (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    if (!isPlainObject(req.body)) {
      res.status(400).json({ error: "Request body must be a JSON object", code: "invalid_request" });
      return;
    }
    const allowed = new Set(["manifest", "expectedDigest", "confirmed", "overwrite"]);
    if (Object.keys(req.body).some((key) => !allowed.has(key))) {
      res.status(400).json({
        error: "Request body contains an unsupported field",
        code: "invalid_request",
      });
      return;
    }
    try {
      const installed = installPluginFromControl(req.body.manifest, {
        expectedDigest: req.body.expectedDigest,
        confirmed: req.body.confirmed,
        overwrite: req.body.overwrite,
      }, controlOptions);
      res.status(201).json(installed);
    } catch (error) {
      if (error instanceof PluginControlError) {
        res.status(error.status).json({
          error: error.message,
          code: error.code,
          ...error.extra,
        });
        return;
      }
      res.status(500).json({ error: "Unable to install plugin", code: "internal_error" });
    }
  });

  const enablement = (enabled: boolean) => (req: Request, res: Response): void => {
    res.setHeader("Cache-Control", "no-store");
    if (req.body !== undefined && !isPlainObject(req.body)) {
      res.status(400).json({ error: "Request body must be empty", code: "invalid_request" });
      return;
    }
    try {
      const user = (req as AuthenticatedRequest).user!;
      const result = setPluginEnablement(
        user.id,
        String(req.params.id ?? ""),
        enabled,
        controlOptions,
      );
      res.json({
        schemaVersion: PLUGIN_CONTROL_SCHEMA,
        pluginId: String(req.params.id ?? ""),
        enabled,
        preferences: result.preferences,
      });
    } catch (error) {
      if (error instanceof PluginControlError) {
        res.status(error.status).json({
          error: error.message,
          code: error.code,
          ...error.extra,
        });
        return;
      }
      res.status(500).json({ error: "Unable to change plugin enablement", code: "internal_error" });
    }
  };
  router.post("/plugins/control/:id/enable", requireUser, enablement(true));
  router.post("/plugins/control/:id/disable", requireUser, enablement(false));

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
