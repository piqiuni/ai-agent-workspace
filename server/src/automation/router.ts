import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { CdpBrowserBroker } from "./cdpBrowserBroker.js";
import { resolveAutomationMentions } from "./contextResolver.js";
import { DesktopBridge } from "./desktopBridge.js";
import {
  authorizeAutomationAction,
  createAutomationApproval,
  decideAutomationApproval,
  getAutomationPolicy,
  listAutomationApprovals,
  redactAutomationText,
  setAutomationPolicy,
} from "./policy.js";
import {
  AutomationError,
  MAX_CONTEXT_ITEMS,
  isAutomationActionKind,
  isAutomationMentionKind,
  type AutomationActionResult,
  type AutomationMentionRequest,
  type AutomationPolicy,
  type AutomationPolicyUpdate,
  type AutomationStatusResponse,
} from "./types.js";

export interface AutomationRouterDeps {
  broker?: CdpBrowserBroker;
  desktop?: DesktopBridge;
  getPolicy?: (userId: string) => AutomationPolicy;
  setPolicy?: (userId: string, patch: AutomationPolicyUpdate) => AutomationPolicy;
}

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof AutomationError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(502).json({
    error: redactAutomationText(
      error instanceof Error ? error.message : "Automation request failed",
      200,
    ),
    code: "automation_error",
  });
}

export function createAutomationRouter(deps: AutomationRouterDeps = {}): express.Router {
  const broker = deps.broker ?? new CdpBrowserBroker();
  const desktop = deps.desktop ?? new DesktopBridge();
  const readPolicy = deps.getPolicy ?? getAutomationPolicy;
  const writePolicy = deps.setPolicy ?? setAutomationPolicy;

  const router = express.Router();
  router.use(requireUser);

  router.get("/policy", (req, res) => {
    res.json({ policy: readPolicy(userIdOf(req)) });
  });

  router.put("/policy", (req, res) => {
    try {
      const policy = writePolicy(userIdOf(req), (req.body ?? {}) as AutomationPolicyUpdate);
      res.json({ policy });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/status", async (req, res) => {
    const policy = readPolicy(userIdOf(req));
    let cdpAvailable = false;
    let tabCount = 0;
    let cdpReason: string | null = null;
    try {
      const tabs = await broker.listTabs(policy.cdpEndpoint);
      cdpAvailable = true;
      tabCount = tabs.length;
    } catch (error) {
      cdpReason = error instanceof AutomationError ? error.code : "cdp_unavailable";
    }
    const desktopStatus = await desktop.getStatus(policy.desktopBridgeMode);
    const payload: AutomationStatusResponse = {
      cdp: {
        endpoint: policy.cdpEndpoint,
        available: cdpAvailable,
        tabCount,
        reason: cdpReason,
      },
      desktop: desktopStatus,
      policy: {
        readOnlyEnabled: policy.readOnlyEnabled,
        allowScreenshots: policy.allowScreenshots,
        actionsEnabled: policy.actionsEnabled,
        requireApproval: policy.requireApproval,
        desktopBridgeMode: policy.desktopBridgeMode,
      },
    };
    res.json(payload);
  });

  router.get("/browser/tabs", async (req, res) => {
    try {
      const policy = readPolicy(userIdOf(req));
      if (!policy.readOnlyEnabled) {
        throw new AutomationError(403, "automation_readonly_disabled", "Read-only inspection is disabled");
      }
      const tabs = await broker.listTabs(policy.cdpEndpoint);
      res.json({ tabs });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/desktop/windows", async (req, res) => {
    try {
      const policy = readPolicy(userIdOf(req));
      if (!policy.readOnlyEnabled) {
        throw new AutomationError(403, "automation_readonly_disabled", "Read-only inspection is disabled");
      }
      const windows = await desktop.listWindows(policy.desktopBridgeMode);
      const status = await desktop.getStatus(policy.desktopBridgeMode);
      res.json({ windows, status });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/desktop/screens", async (req, res) => {
    try {
      const policy = readPolicy(userIdOf(req));
      if (!policy.readOnlyEnabled) {
        throw new AutomationError(403, "automation_readonly_disabled", "Read-only inspection is disabled");
      }
      const screens = await desktop.listScreens(policy.desktopBridgeMode);
      const status = await desktop.getStatus(policy.desktopBridgeMode);
      res.json({ screens, status });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/context/resolve", async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (!Array.isArray(body.mentions)) {
        throw new AutomationError(400, "invalid_mentions", "mentions must be an array");
      }
      if (body.mentions.length > MAX_CONTEXT_ITEMS) {
        throw new AutomationError(400, "too_many_mentions", `Maximum ${MAX_CONTEXT_ITEMS} mentions per request`);
      }
      const mentions: AutomationMentionRequest[] = body.mentions.map((entry) => {
        if (!entry || typeof entry !== "object") {
          throw new AutomationError(400, "invalid_mention", "Each mention must be an object");
        }
        const record = entry as Record<string, unknown>;
        if (!isAutomationMentionKind(record.kind)) {
          throw new AutomationError(400, "invalid_mention_kind", "Invalid automation mention kind");
        }
        return {
          kind: record.kind,
          targetId: typeof record.targetId === "string" ? record.targetId.trim() : undefined,
          token: typeof record.token === "string" ? record.token.trim().slice(0, 160) : undefined,
          includeScreenshot: Boolean(record.includeScreenshot),
        };
      });
      const policy = readPolicy(userIdOf(req));
      const items = await resolveAutomationMentions(mentions, policy, { broker, desktop });
      res.json({ items });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/approvals", (req, res) => {
    const limit = typeof req.query.limit === "string" ? Number(req.query.limit) : 30;
    res.json({ approvals: listAutomationApprovals(userIdOf(req), Number.isFinite(limit) ? limit : 30) });
  });

  router.post("/approvals", (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (!isAutomationActionKind(body.actionKind)) {
        throw new AutomationError(400, "invalid_action_kind", "Invalid automation action kind");
      }
      const policy = readPolicy(userIdOf(req));
      const approval = createAutomationApproval(userIdOf(req), policy, {
        actionKind: body.actionKind,
        targetId: typeof body.targetId === "string" ? body.targetId : "",
        url: typeof body.url === "string" ? body.url : undefined,
        selector: typeof body.selector === "string" ? body.selector : undefined,
        text: typeof body.text === "string" ? body.text : undefined,
        key: typeof body.key === "string" ? body.key : undefined,
        deltaY: typeof body.deltaY === "number" ? body.deltaY : undefined,
        reason: typeof body.reason === "string" ? body.reason : undefined,
        ttlMs: typeof body.ttlMs === "number" ? body.ttlMs : undefined,
      });
      res.status(201).json({ approval });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/approvals/:id/approve", (req, res) => {
    try {
      const approval = decideAutomationApproval(userIdOf(req), String(req.params.id ?? ""), "approved");
      res.json({ approval });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/approvals/:id/deny", (req, res) => {
    try {
      const approval = decideAutomationApproval(userIdOf(req), String(req.params.id ?? ""), "denied");
      res.json({ approval });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/actions/execute", async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (!isAutomationActionKind(body.actionKind)) {
        throw new AutomationError(400, "invalid_action_kind", "Invalid automation action kind");
      }
      const actionRequest = {
        actionKind: body.actionKind,
        targetId: typeof body.targetId === "string" ? body.targetId.trim() : "",
        url: typeof body.url === "string" ? body.url : undefined,
        selector: typeof body.selector === "string" ? body.selector : undefined,
        text: typeof body.text === "string" ? body.text : undefined,
        key: typeof body.key === "string" ? body.key : undefined,
        deltaY: typeof body.deltaY === "number" ? body.deltaY : undefined,
        approvalId: typeof body.approvalId === "string" ? body.approvalId : undefined,
      };
      const userId = userIdOf(req);
      const policy = readPolicy(userId);
      if (actionRequest.actionKind !== "navigate" && policy.desktopBridgeMode !== "approval-gated") {
        throw new AutomationError(
          403,
          "desktop_actions_disabled",
          `Desktop bridge mode "${policy.desktopBridgeMode}" does not permit UI actions`,
        );
      }
      const auth = authorizeAutomationAction(userId, policy, actionRequest);

      let result: AutomationActionResult;
      if (actionRequest.actionKind === "navigate") {
        const nav = await broker.navigateTab(
          policy.cdpEndpoint,
          actionRequest.targetId,
          auth.safeUrl!.toString(),
          policy.allowedUrlHosts,
        );
        result = {
          ok: true,
          actionKind: "navigate",
          targetId: nav.tabId,
          source: "cdp",
          detail: `Navigated to ${nav.url}`,
          approvalId: auth.consumedApprovalId,
        };
      } else {
        const exec = await desktop.executeAction(policy.desktopBridgeMode, actionRequest);
        result = {
          ok: true,
          actionKind: actionRequest.actionKind,
          targetId: actionRequest.targetId,
          source: "desktop-slipwing",
          detail: exec.detail,
          approvalId: auth.consumedApprovalId,
        };
      }
      res.json({ result });
    } catch (error) {
      sendError(res, error);
    }
  });

  return router;
}

export const automationRouter = createAutomationRouter();
