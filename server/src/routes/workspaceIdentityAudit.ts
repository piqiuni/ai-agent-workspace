import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { db, listHosts } from "../db.js";
import { auditWorkspaceIdentities } from "../db/workspaceIdentityMigration.js";

export function registerWorkspaceIdentityAuditRoute(router: express.Router): void {
  /**
   * Read-only diagnostics for operators. Same-Host duplicates are reconciled at
   * startup when safe; ambiguous rows remain visible here. Matching roots on
   * different Hosts are diagnostic only and never merge.
   */
  router.get("/workspaces/identity-audit", requireUser, (req: Request, res: Response) => {
    const userId = (req as AuthenticatedRequest).user!.id;
    const hostNames = new Map(
      listHosts(userId).map((host) => [host.id, host.config.name] as const),
    );
    res.setHeader("Cache-Control", "no-store");
    res.json({
      revision: "workspace-identity-audit-v1",
      groups: auditWorkspaceIdentities(db, userId).map((group) => ({
        ...group,
        hosts: group.hostIds.map((hostId) => ({
          id: hostId,
          name: hostNames.get(hostId) ?? null,
        })),
      })),
      policy: {
        autoMergeScope: "same_host_unambiguous_only",
        crossHostMergeAllowed: false,
        cleanupAuthority: "explicit_user_action",
      },
    });
  });
}
