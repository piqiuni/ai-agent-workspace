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

requestsRouter.post("/:id/requests/:requestId", requireUser, (req: Request, res: Response) => {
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
      const outcome = respondAcpPermission(
        user.id,
        host.id,
        String(req.params.requestId),
        acpDecision,
      );
      if (outcome === "stale") {
        res.status(404).json({ error: "request is no longer pending" });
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
  (req: Request, res: Response) => {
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
        const outcome = respondAcpPermission(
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
