import fs from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  deleteImageStudioItem,
  generateStudioImages,
  getImageStudioSettingsPublic,
  listImageStudioItems,
  prepareImageStudioArchive,
  resolveImageStudioFile,
  updateImageStudioSettings,
  type ImageStudioGenerateDeps,
} from "../imageStudio/service.js";
import { analyzeImageStyle, type StyleAnalysisDeps } from "../imageStudio/styleAnalysis.js";
import {
  discoverImageStudioModels,
  testImageStudioProtocol,
  type ImageStudioDiscoveryDeps,
} from "../imageStudio/protocolDiscovery.js";
import { isDirectLoopbackRequest } from "./modelGateway.js";
import { listSafeDirectModelEndpoints } from "../recap/directModelConfig.js";
import { ImageStudioError } from "../imageStudio/types.js";

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof ImageStudioError) {
    res.status(error.status).json({
      error: error.message,
      code: error.code,
      ...(error.details ?? {}),
    });
    return;
  }
  res.status(500).json({
    error: "Image Studio request failed",
    code: "image_studio_error",
  });
}

function safeDownloadFilename(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]+/g, "-").slice(-80);
  return cleaned || "generated-image.png";
}

export function createImageStudioRouter(
  deps: ImageStudioGenerateDeps & StyleAnalysisDeps & ImageStudioDiscoveryDeps = {},
): express.Router {
  const router = express.Router();
  router.use(requireUser);

  router.get("/settings", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const uid = userIdOf(req);
      res.json({
        settings: getImageStudioSettingsPublic(uid),
        modelEndpoints: listSafeDirectModelEndpoints(uid),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.put("/settings", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const settings = updateImageStudioSettings(userIdOf(req), req.body, deps.masterSecret);
      res.json({ settings });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/generate", async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const result = await generateStudioImages(userIdOf(req), req.body, deps);
      res.status(201).json(result);
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/analyze-style", async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const result = await analyzeImageStyle(userIdOf(req), req.body, deps);
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/discover-models", async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const result = await discoverImageStudioModels(userIdOf(req), req.body, {
        ...deps,
        isDirectLoopback: deps.isDirectLoopback ?? isDirectLoopbackRequest(req),
      });
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/test-protocol", async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const { status, result } = await testImageStudioProtocol(userIdOf(req), req.body, {
        ...deps,
        isDirectLoopback: deps.isDirectLoopback ?? isDirectLoopbackRequest(req),
      });
      res.status(status).json(result);
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/items", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const result = listImageStudioItems(userIdOf(req), {
        limit: Number(req.query.limit),
        offset: Number(req.query.offset),
        search: typeof req.query.search === "string" ? req.query.search : "",
        category: typeof req.query.category === "string" ? req.query.category : "",
      });
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/items/archive", async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    let archive: Awaited<ReturnType<typeof prepareImageStudioArchive>> | null = null;
    try {
      const ids = (req.body as { ids?: unknown } | undefined)?.ids;
      archive = await prepareImageStudioArchive(userIdOf(req), ids, deps.dataDir);
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Length", String(archive.contentLength));
      res.setHeader("Content-Disposition", `attachment; filename="${archive.filename}"`);
      res.status(200);
      await pipeline(Readable.from(archive.stream), res);
    } catch (error) {
      if (archive) await archive.close().catch(() => undefined);
      if (!res.headersSent) sendError(res, error);
      else if (!res.destroyed) res.destroy(error instanceof Error ? error : undefined);
    }
  });

  router.get("/items/:id/file", (req: Request, res: Response) => {
    try {
      const found = resolveImageStudioFile(userIdOf(req), String(req.params.id), deps.dataDir);
      if (!found) {
        res.status(404).json({ error: "image not found", code: "image_not_found" });
        return;
      }
      const download = String(req.query.download ?? "") === "1";
      const safeName = safeDownloadFilename(found.filename);
      res.setHeader("Content-Type", found.row.mime);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, max-age=3600");
      res.setHeader(
        "Content-Disposition",
        `${download ? "attachment" : "inline"}; filename="${safeName}"`,
      );
      const stream = fs.createReadStream(found.absolutePath);
      stream.on("error", () => {
        if (!res.headersSent) {
          res.status(404).json({ error: "image not found", code: "image_not_found" });
        } else {
          res.end();
        }
      });
      stream.pipe(res);
    } catch (error) {
      sendError(res, error);
    }
  });

  router.delete("/items/:id", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const ok = deleteImageStudioItem(userIdOf(req), String(req.params.id), deps.dataDir);
      if (!ok) {
        res.status(404).json({ error: "image not found", code: "image_not_found" });
        return;
      }
      res.json({ ok: true });
    } catch (error) {
      sendError(res, error);
    }
  });

  return router;
}

export const imageStudioRouter = createImageStudioRouter();
