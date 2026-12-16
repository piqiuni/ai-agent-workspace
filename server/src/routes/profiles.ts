import express, { type Request, type Response } from "express";

import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { csrfProtection } from "../csrf.js";
import {
  bindProfileToHost,
  createProfile,
  deleteProfile,
  getProfile,
  listProfiles,
  recordProfileApplication,
  unbindProfileFromHost,
  updateProfile,
  type ProfileStoreFailure,
  type ProfileView,
} from "../profileStore.js";
import { listHosts } from "../db.js";
import { hostProviderEnabled } from "../hostProviderEnablement.js";
import {
  applyRuntimeProfile,
  runtimeCapabilities,
  runtimeProfileDiff,
  RuntimeProfileError,
} from "../cliRuntimeConfigs.js";
import {
  applyNativeConfig,
  previewNativeConfig,
  viewNativeConfig,
} from "../cliNativeConfigs/service.js";
import { CliNativeConfigError } from "../cliNativeConfigs/types.js";

/**
 * ADR 0024 §5: Owner-authenticated ProfileV1 CRUD and Host binding routes.
 * All responses disable HTTP caching (`Cache-Control: no-store`).
 */
export const profilesRouter = express.Router();

function sendFailure(res: Response, failure: ProfileStoreFailure): void {
  res.status(failure.httpStatus).json({
    error: failure.error,
    code: failure.code,
    ...(failure.field ? { field: failure.field } : {}),
    ...(failure.classification ? { classification: failure.classification } : {}),
    ...(failure.conflict ? { conflict: failure.conflict } : {}),
  });
}

function sendRuntimeFailure(res: Response, error: unknown): void {
  if (error instanceof RuntimeProfileError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(502).json({ error: (error as Error).message, code: "upstream_failed" });
}

function requireProfile(
  userId: string,
  profileId: string,
): ProfileView | null {
  const result = getProfile(userId, profileId);
  return result.ok ? result.profile : null;
}

function nativeFieldsFromProfile(profile: ProfileView): Record<string, string> {
  const values = profile.syncable;
  const fields: Record<string, string> = {};
  if (values.defaultModel) fields.model = values.defaultModel;
  if (profile.providerId === "codex") {
    if (values.reasoningEffort) fields.model_reasoning_effort = values.reasoningEffort;
    if (values.defaultPermission === "readonly") {
      fields.approval_policy = "on-request";
      fields.sandbox_mode = "read-only";
    } else if (values.defaultPermission === "workspace") {
      fields.approval_policy = "on-request";
      fields.sandbox_mode = "workspace-write";
    } else if (values.defaultPermission === "full") {
      fields.approval_policy = "never";
      fields.sandbox_mode = "danger-full-access";
    }
  } else if (profile.providerId === "claude-code") {
    if (values.reasoningEffort) fields.effort = values.reasoningEffort;
    if (values.defaultPermission === "full") fields["permissions.defaultMode"] = "bypassPermissions";
    else if (values.defaultPermission === "workspace") fields["permissions.defaultMode"] = "acceptEdits";
    else if (values.defaultPermission === "readonly") fields["permissions.defaultMode"] = "default";
  } else {
    if (values.reasoningEffort) fields.effort = values.reasoningEffort;
    if (values.defaultMode && values.defaultMode !== "default") fields.mode = values.defaultMode;
  }
  return fields;
}

profilesRouter.get("/", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.setHeader("Cache-Control", "no-store");
  res.json({ profiles: listProfiles(user.id) });
});

profilesRouter.post("/", requireUser, csrfProtection, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.setHeader("Cache-Control", "no-store");
  const result = createProfile(user.id, req.body);
  if (!result.ok) {
    sendFailure(res, result);
    return;
  }
  res.status(201).json({ profile: result.profile });
});

profilesRouter.get("/:id", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.setHeader("Cache-Control", "no-store");
  const result = getProfile(user.id, String(req.params.id));
  if (!result.ok) {
    sendFailure(res, result);
    return;
  }
  res.json({ profile: result.profile });
});

profilesRouter.put("/:id", requireUser, csrfProtection, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.setHeader("Cache-Control", "no-store");
  const result = updateProfile(user.id, String(req.params.id), req.body);
  if (!result.ok) {
    sendFailure(res, result);
    return;
  }
  res.json({
    profile: result.profile,
    unchanged: result.unchanged,
    ...(result.converged ? { converged: true } : {}),
  });
});

profilesRouter.delete("/:id", requireUser, csrfProtection, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.setHeader("Cache-Control", "no-store");
  const result = deleteProfile(user.id, String(req.params.id));
  if (!result.ok) {
    sendFailure(res, result);
    return;
  }
  res.json({ deleted: result.deleted, profileId: result.profileId });
});

profilesRouter.post(
  "/:id/bindings",
  requireUser,
  csrfProtection,
  (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    res.setHeader("Cache-Control", "no-store");
    const result = bindProfileToHost(user.id, String(req.params.id), req.body);
    if (!result.ok) {
      sendFailure(res, result);
      return;
    }
    res.status(201).json({ binding: result.binding, profile: result.profile });
  },
);

profilesRouter.delete(
  "/:id/bindings/:hostId",
  requireUser,
  csrfProtection,
  (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    res.setHeader("Cache-Control", "no-store");
    const result = unbindProfileFromHost(
      user.id,
      String(req.params.id),
      String(req.params.hostId),
    );
    if (!result.ok) {
      sendFailure(res, result);
      return;
    }
    res.json({
      unbound: result.unbound,
      profileId: result.profileId,
      hostId: result.hostId,
      profile: result.profile,
    });
  },
);

profilesRouter.get("/:id/targets", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.setHeader("Cache-Control", "no-store");
  const profile = requireProfile(user.id, String(req.params.id));
  if (!profile) {
    res.status(404).json({ error: "profile was not found for this owner", code: "profile_not_found" });
    return;
  }
  const targets = listHosts(user.id)
    .filter((host) => host.config.enabled !== false && hostProviderEnabled(host.config, profile.providerId))
    .slice(0, 64)
    .map((host) => {
      const capabilities = runtimeCapabilities(user.id, host, profile.providerId);
      return {
        hostId: host.id,
        hostName: host.config.name,
        hostKind: host.config.kind,
        bound: profile.hostBindings.some((binding) => binding.hostId === host.id),
        capabilities,
        diff: runtimeProfileDiff(profile, capabilities),
      };
    });
  res.json({ profile, targets });
});

profilesRouter.post("/:id/apply", requireUser, csrfProtection, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.setHeader("Cache-Control", "no-store");
  const profile = requireProfile(user.id, String(req.params.id));
  if (!profile) {
    res.status(404).json({ error: "profile was not found for this owner", code: "profile_not_found" });
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (body.confirmed !== true) {
    res.status(400).json({
      error: "explicit confirmation is required before applying a Runtime Profile",
      code: "profile_apply_confirmation_required",
    });
    return;
  }
  const hostId = String(body.hostId ?? "").trim();
  if (!hostId) {
    res.status(400).json({ error: "hostId is required", code: "profile_validation_failed" });
    return;
  }
  const workspaceId =
    typeof body.workspaceId === "string" && body.workspaceId.trim()
      ? body.workspaceId.trim()
      : null;
  try {
    const applied = await applyRuntimeProfile(
      user.id,
      profile,
      hostId,
      profile.providerId,
      workspaceId,
    );
    const recorded = recordProfileApplication(user.id, profile.id, {
      hostId,
      revision: profile.revision,
      digest: profile.digest,
      status: "applied",
    });
    if (!recorded.ok) {
      sendFailure(res, recorded);
      return;
    }
    res.json({ profile, binding: recorded.binding, apply: applied });
  } catch (error) {
    recordProfileApplication(user.id, profile.id, {
      hostId,
      revision: profile.revision,
      digest: profile.digest,
      status: "failed",
      error: (error as Error).message,
    });
    sendRuntimeFailure(res, error);
  }
});

profilesRouter.post("/:id/sync", requireUser, csrfProtection, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.setHeader("Cache-Control", "no-store");
  const profile = requireProfile(user.id, String(req.params.id));
  if (!profile) {
    res.status(404).json({ error: "profile was not found for this owner", code: "profile_not_found" });
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (body.confirmed !== true) {
    res.status(400).json({
      error: "explicit confirmation is required before syncing a Runtime Profile",
      code: "profile_apply_confirmation_required",
    });
    return;
  }
  const hostIds = Array.isArray(body.hostIds)
    ? body.hostIds.map(String).map((id) => id.trim()).filter(Boolean)
    : [];
  if (hostIds.length === 0 || hostIds.length > 32 || new Set(hostIds).size !== hostIds.length) {
    res.status(400).json({
      error: "hostIds must contain 1..32 unique Host identifiers",
      code: "profile_validation_failed",
    });
    return;
  }
  const workspaceId =
    typeof body.workspaceId === "string" && body.workspaceId.trim()
      ? body.workspaceId.trim()
      : null;
  const results: Array<{
    hostId: string;
    status: "applied" | "failed";
    apply?: unknown;
    code?: string;
    error?: string;
  }> = [];
  for (const hostId of hostIds) {
    try {
      const applied = await applyRuntimeProfile(
        user.id,
        profile,
        hostId,
        profile.providerId,
        workspaceId,
      );
      const recorded = recordProfileApplication(user.id, profile.id, {
        hostId,
        revision: profile.revision,
        digest: profile.digest,
        status: "applied",
      });
      if (!recorded.ok) {
        results.push({
          hostId,
          status: "failed",
          code: recorded.code,
          error: recorded.error,
        });
        continue;
      }
      results.push({ hostId, status: "applied", apply: applied });
    } catch (error) {
      const failure =
        error instanceof RuntimeProfileError
          ? { code: error.code, error: error.message }
          : { code: "upstream_failed", error: (error as Error).message };
      recordProfileApplication(user.id, profile.id, {
        hostId,
        revision: profile.revision,
        digest: profile.digest,
        status: "failed",
        error: failure.error,
      });
      results.push({ hostId, status: "failed", ...failure });
    }
  }
  res.json({
    profile,
    results,
    applied: results.filter((entry) => entry.status === "applied").length,
    failed: results.filter((entry) => entry.status === "failed").length,
  });
});

profilesRouter.post(
  "/:id/apply-native",
  requireUser,
  csrfProtection,
  async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    res.setHeader("Cache-Control", "no-store");
    const profile = requireProfile(user.id, String(req.params.id));
    if (!profile) {
      res.status(404).json({ error: "profile was not found for this owner", code: "profile_not_found" });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const hostId = String(body.hostId ?? "").trim();
    if (!hostId) {
      res.status(400).json({ error: "hostId is required", code: "profile_validation_failed" });
      return;
    }
    const fields = nativeFieldsFromProfile(profile);
    try {
      const view = await viewNativeConfig(user.id, hostId, profile.providerId);
      if (!view.available) {
        res.status(409).json({
          error: view.reason ?? "native config editing is unavailable",
          code: view.code ?? "config_unavailable",
        });
        return;
      }
      const preview = await previewNativeConfig(user.id, hostId, profile.providerId, fields);
      const applied = await applyNativeConfig(user.id, hostId, profile.providerId, fields, {
        confirmed: body.confirmed === true,
        expectedDigest:
          typeof body.expectedDigest === "string"
            ? body.expectedDigest
            : preview.revision.digest,
      });
      const recorded = recordProfileApplication(user.id, profile.id, {
        hostId,
        revision: profile.revision,
        digest: profile.digest,
        status: "applied",
      });
      res.json({ profile, binding: recorded.ok ? recorded.binding : null, preview, apply: applied });
    } catch (error) {
      if (error instanceof CliNativeConfigError) {
        recordProfileApplication(user.id, profile.id, {
          hostId,
          revision: profile.revision,
          digest: profile.digest,
          status: error.code === "config_confirmation_required" ? "skipped" : "failed",
          error: error.message,
        });
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      res.status(502).json({ error: (error as Error).message, code: "upstream_failed" });
    }
  },
);

profilesRouter.post(
  "/:id/sync-native",
  requireUser,
  csrfProtection,
  async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    res.setHeader("Cache-Control", "no-store");
    const profile = requireProfile(user.id, String(req.params.id));
    if (!profile) {
      res.status(404).json({ error: "profile was not found for this owner", code: "profile_not_found" });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const hostIds = Array.isArray(body.hostIds)
      ? body.hostIds.map(String).map((id) => id.trim()).filter(Boolean)
      : [];
    if (hostIds.length === 0 || hostIds.length > 32 || new Set(hostIds).size !== hostIds.length) {
      res.status(400).json({
        error: "hostIds must contain 1..32 unique Host identifiers",
        code: "profile_validation_failed",
      });
      return;
    }
    const fields = nativeFieldsFromProfile(profile);
    const expectedByHost =
      body.expectedDigests &&
      typeof body.expectedDigests === "object" &&
      !Array.isArray(body.expectedDigests)
        ? (body.expectedDigests as Record<string, unknown>)
        : {};
    const results: Array<Record<string, unknown>> = [];
    for (const hostId of hostIds) {
      try {
        const view = await viewNativeConfig(user.id, hostId, profile.providerId);
        if (!view.available) {
          results.push({
            hostId,
            status: "skipped",
            code: view.code ?? "config_unavailable",
            error: view.reason ?? "native config editing is unavailable",
          });
          recordProfileApplication(user.id, profile.id, {
            hostId,
            revision: profile.revision,
            digest: profile.digest,
            status: "skipped",
            error: view.reason,
          });
          continue;
        }
        const preview = await previewNativeConfig(user.id, hostId, profile.providerId, fields);
        const applied = await applyNativeConfig(user.id, hostId, profile.providerId, fields, {
          confirmed: body.confirmed === true,
          expectedDigest:
            typeof expectedByHost[hostId] === "string"
              ? expectedByHost[hostId]
              : preview.revision.digest,
        });
        recordProfileApplication(user.id, profile.id, {
          hostId,
          revision: profile.revision,
          digest: profile.digest,
          status: "applied",
        });
        results.push({ hostId, status: "applied", preview, apply: applied });
      } catch (error) {
        const failure =
          error instanceof CliNativeConfigError
            ? { code: error.code, error: error.message }
            : { code: "upstream_failed", error: (error as Error).message };
        recordProfileApplication(user.id, profile.id, {
          hostId,
          revision: profile.revision,
          digest: profile.digest,
          status: "failed",
          error: failure.error,
        });
        results.push({ hostId, status: "failed", ...failure });
      }
    }
    res.json({
      profile,
      results,
      applied: results.filter((entry) => entry.status === "applied").length,
      skipped: results.filter((entry) => entry.status === "skipped").length,
      failed: results.filter((entry) => entry.status === "failed").length,
    });
  },
);
