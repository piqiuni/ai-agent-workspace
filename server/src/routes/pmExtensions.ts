import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { db, getProject } from "../db.js";
import { listPluginProjectGrants } from "../db/pluginProjectGrants.js";
import { discoverLocalPlugins, type DiscoverLocalPluginsOptions } from "../plugins/manifestDiscovery.js";
import { findPluginContractConflicts } from "../plugins/projectAccess.js";
import {
  mutateProjectGrant, pluginManifestDigest, ProjectExtensionError,
} from "../plugins/projectGrantService.js";

export function createPmExtensionsRouter(options?: DiscoverLocalPluginsOptions): express.Router {
  const router = express.Router({ mergeParams: true });
  router.use(requireUser);
  router.use((req: Request, res: Response, next) => {
    res.setHeader("Cache-Control", "no-store");
    const userId = (req as AuthenticatedRequest).user!.id;
    if (!getProject(userId, String(req.params.id ?? ""))) {
      res.status(404).json({ error: "Project not found", code: "project_not_found" });
      return;
    }
    next();
  });
  router.get("/extensions", (req: Request, res: Response) => {
    const userId = (req as AuthenticatedRequest).user!.id;
    const projectId = String(req.params.id ?? "");
    const discovered = discoverLocalPlugins(options);
    res.json({
      projectId, plugins: discovered.plugins,
      diagnostics: discovered.diagnostics,
      conflicts: findPluginContractConflicts(discovered.plugins),
      grants: listPluginProjectGrants(db, userId, projectId),
      manifests: discovered.plugins.map((plugin) => ({
        pluginId: plugin.id, digest: pluginManifestDigest(plugin),
      })),
    });
  });
  const mutate = (action: "grant" | "revoke") => (req: Request, res: Response): void => {
    try {
      const body = req.body as Record<string, unknown>;
      const allowed = action === "grant"
        ? ["pluginId", "permissions", "manifestDigest", "operationId"]
        : ["expectedRevision", "operationId"];
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).some((key) => !allowed.includes(key))) {
        throw new ProjectExtensionError("validation_failed", 400, "Invalid grant request");
      }
      const operationId = req.header("Idempotency-Key") ??
        (typeof body.operationId === "string" ? body.operationId : "");
      const discovery = action === "grant" ? discoverLocalPlugins(options) : null;
      const plugin = discovery?.plugins.find((entry) => entry.id === body.pluginId);
      if (discovery) {
        const conflicts = findPluginContractConflicts(discovery.plugins);
        if (conflicts.namespaceConflicts.some(entry => entry.pluginIds.includes(String(body.pluginId))) ||
            conflicts.contributionConflicts.some(entry => entry.pluginIds.includes(String(body.pluginId)))) {
          throw new ProjectExtensionError("conflict", 409, "Plugin declaration identity conflicts");
        }
      }
      const grant = mutateProjectGrant(db, {
        userId: (req as AuthenticatedRequest).user!.id,
        projectId: String(req.params.id ?? ""), operationId, action, body,
        plugin, grantId: action === "revoke" ? String(req.params.grantId ?? "") : undefined,
      });
      res.status(action === "grant" ? 201 : 200).json({ grant, operationId });
    } catch (error) {
      if (error instanceof ProjectExtensionError) {
        res.status(error.status).json({ error: error.message, code: error.code });
      } else {
        res.status(500).json({ error: "Project extension operation failed", code: "internal_error" });
      }
    }
  };
  router.post("/extensions/grants", mutate("grant"));
  router.post("/extensions/grants/:grantId/revoke", mutate("revoke"));
  return router;
}
