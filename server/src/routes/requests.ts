import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { getHost } from "../db.js";
import {
  pendingRequestsFor,
  pendingRequestsSnapshotFor,
  respondToRequest,
} from "../hub.js";
import { assertStructuredApprovalOwner, InputWriteError } from "../codexInput.js";
import { buildRequestInventory } from "../requestInventory.js";
import {
  nativeUserInputResult,
  projectUserInputRequest,
  projectUserInputRequests,
  UserInputError,
  validateUserInputResponse,
} from "../userInputRequests.js";
import {
  acpPermissionFor,
  AcpProviderError,
  pendingAcpPermissionsFor,
  respondAcpPermission,
} from "../providers/acp.js";

export const requestsRouter = express.Router();

const nativeDecisions = new Map([
  ["approved", "accept"], ["approve", "accept"], ["accept", "accept"],
  ["approved_for_session", "acceptForSession"],
  ["denied", "decline"], ["deny", "decline"], ["decline", "decline"],
  ["abort", "cancel"],
]);

requestsRouter.get("/:id/requests", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found" });
    return;
  }
  // One read is the source of truth for both the request list and whether the
  // Host was connected while that list was captured.
  const snapshot = pendingRequestsSnapshotFor(user.id, host.id);
  const acpRequests = pendingAcpPermissionsFor(user.id, host.id).map((pending) => ({
    id: pending.requestId,
    hostId: host.id,
    userId: user.id,
    method: "session/request_permission",
    params: {
      threadId: pending.canonicalSessionId,
      reason: pending.title,
      toolCallId: pending.toolCallId,
      options: pending.options,
    },
    at: pending.at,
  }));
  const requests = [...snapshot.requests, ...acpRequests];
  res.json({
    ...snapshot,
    connected: snapshot.connected || acpRequests.length > 0,
    hostStatus: acpRequests.length > 0 ? "online" : snapshot.hostStatus,
    requests,
    inventory: buildRequestInventory(requests),
  });
});

requestsRouter.get(
  "/:id/sessions/:sid/user-input",
  requireUser,
  (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const host = getHost(user.id, String(req.params.id));
    if (!host) {
      res.status(404).json({ error: "host not found", code: "not_found" });
      return;
    }
    const sessionId = String(req.params.sid);
    const snapshot = pendingRequestsSnapshotFor(user.id, host.id);
    if (!snapshot.connected || snapshot.hostStatus !== "online") {
      res.status(503).json({
        error: "Host is not connected; user-input status is unknown",
        code: "host_offline",
        connected: snapshot.connected,
        hostStatus: snapshot.hostStatus,
      });
      return;
    }
    const requests = snapshot.requests.filter(
      (request) => request.params.threadId === sessionId,
    );
    res.setHeader("Cache-Control", "no-store").json({
      schemaVersion: 1,
      requests: projectUserInputRequests(requests, sessionId),
      connected: true,
      hostStatus: "online",
    });
  },
);

requestsRouter.post(
  "/:id/sessions/:sid/user-input/:requestId",
  requireUser,
  (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const host = getHost(user.id, String(req.params.id));
    if (!host) {
      res.status(404).json({ error: "host not found", code: "not_found" });
      return;
    }
    const sessionId = String(req.params.sid);
    const requestId = String(req.params.requestId);
    const pending = pendingRequestsFor(user.id, host.id).find(
      (entry) => entry.id === requestId,
    );
    if (!pending) {
      res.status(404).json({ error: "This request is no longer pending", code: "stale" });
      return;
    }
    if (pending.params.threadId !== sessionId) {
      res.status(409).json({
        error: "This request belongs to another session",
        code: "session_mismatch",
      });
      return;
    }
    const projected = projectUserInputRequest(pending, sessionId);
    if (!projected) {
      res.status(400).json({
        error: "This request does not accept user input",
        code: "unsupported_request",
      });
      return;
    }
    try {
      const response = validateUserInputResponse(projected, req.body);
      const native = nativeUserInputResult(projected, response);
      const outcome = respondToRequest(
        user.id,
        host.id,
        requestId,
        native,
        sessionId,
      );
      if (outcome === "stale") {
        res.status(404).json({
          error: "This request is no longer pending",
          code: "stale",
        });
        return;
      }
      if (outcome === "outcome_unknown") {
        res.status(409).json({
          error:
            "The response was dispatched but its Provider outcome is unknown; it will not be replayed",
          code: "operation_outcome_unknown",
        });
        return;
      }
      res.json({ ok: true, requestId, decision: response.decision });
    } catch (error) {
      if (error instanceof UserInputError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      throw error;
    }
  },
);

requestsRouter.post("/:id/requests/:requestId", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found" });
    return;
  }
  const result = (req.body ?? {}) as Record<string, unknown>;
  const acpDecision = String(result.decision ?? "");
  if (acpPermissionFor(user.id, host.id, String(req.params.requestId))) {
    try {
      const outcome = await respondAcpPermission(
        user.id,
        host.id,
        String(req.params.requestId),
        acpDecision,
      );
      if (outcome === "stale") {
        res.status(404).json({ error: "request is no longer pending" });
        return;
      }
      if (outcome === "outcome_unknown") {
        res.status(409).json({
          error:
            "permission was dispatched but its ACP outcome is unknown; it will not be replayed",
          code: "operation_outcome_unknown",
        });
        return;
      }
      res.json({ ok: true });
    } catch (error) {
      if (error instanceof AcpProviderError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      throw error;
    }
    return;
  }
  const pending = pendingRequestsFor(user.id, host.id).find(
    (entry) => entry.id === String(req.params.requestId),
  );
  const pendingThreadId =
    typeof pending?.params.threadId === "string" ? pending.params.threadId : null;
  if (pendingThreadId) {
    try {
      assertStructuredApprovalOwner(host, pendingThreadId);
    } catch (error) {
      if (!(error instanceof InputWriteError)) throw error;
      res.status(409).json({ error: error.message, code: error.code });
      return;
    }
  }
  const outcome = respondToRequest(user.id, host.id, String(req.params.requestId), result);
  if (outcome === "outcome_unknown") {
    res.status(409).json({
      error: "request was dispatched but its Provider outcome is unknown; it will not be replayed",
      code: "operation_outcome_unknown",
    });
    return;
  }
  if (outcome === "stale") {
    res.status(404).json({ error: "request is no longer pending" });
    return;
  }
  res.json({ ok: true });
});

/**
 * Approval decision for a server request raised inside a session. The UI uses
 * the session-scoped path so a decision can never be applied to a request from
 * another thread.
 */
requestsRouter.post(
  "/:id/sessions/:sid/approvals/:requestId",
  requireUser,
  async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const host = getHost(user.id, String(req.params.id));
    if (!host) {
      res.status(404).json({ error: "host not found" });
      return;
    }
    const decision = String((req.body ?? {}).decision ?? "");
    const nativeDecision = nativeDecisions.get(decision);
    if (!nativeDecision) {
      res.status(400).json({ error: "invalid approval decision" });
      return;
    }
    const requestId = String(req.params.requestId);
    const threadId = String(req.params.sid);
    if (
      acpPermissionFor(user.id, host.id, requestId, threadId)
    ) {
      try {
        const outcome = await respondAcpPermission(
          user.id,
          host.id,
          requestId,
          decision,
          threadId,
        );
        if (outcome === "stale") {
          res.status(404).json({ error: "request is no longer pending" });
          return;
        }
        if (outcome === "outcome_unknown") {
          res.status(409).json({
            error:
              "permission was dispatched but its ACP outcome is unknown; it will not be replayed",
            code: "operation_outcome_unknown",
          });
          return;
        }
        res.json({ ok: true });
      } catch (error) {
        if (error instanceof AcpProviderError) {
          res.status(error.status).json({ error: error.message, code: error.code });
          return;
        }
        throw error;
      }
      return;
    }
    const request = pendingRequestsFor(user.id, host.id).find(
      (entry) => entry.id === requestId && entry.params.threadId === threadId,
    );
    if (request) {
      try {
        assertStructuredApprovalOwner(host, threadId);
      } catch (error) {
        if (!(error instanceof InputWriteError)) throw error;
        res.status(409).json({ error: error.message, code: error.code });
        return;
      }
    }
    if (
      request &&
      request.method !== "item/commandExecution/requestApproval" &&
      request.method !== "item/fileChange/requestApproval"
    ) {
      res.status(400).json({ error: "request does not accept an approval decision" });
      return;
    }
    const outcome = respondToRequest(
      user.id,
      host.id,
      requestId,
      { decision: nativeDecision },
      threadId,
    );
    if (outcome === "outcome_unknown") {
      res.status(409).json({
        error: "approval was dispatched but its Provider outcome is unknown; it will not be replayed",
        code: "operation_outcome_unknown",
      });
      return;
    }
    if (outcome === "stale") {
      res.status(404).json({ error: "request is no longer pending" });
      return;
    }
    res.json({ ok: true });
  },
);
