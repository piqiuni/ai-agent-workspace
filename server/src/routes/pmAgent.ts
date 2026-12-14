import express from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { McpSkillsError } from "../mcpSkills/fsFence.js";
import { ProjectDefinitionError } from "../pm/projectDefinitionTypes.js";
import { agentProposalAudit, cancelAgentProposal, confirmAgentProposal,
  previewAgentProposal, queryAgentProject } from "../pm/agentProposals.js";
import type { PmCouplingDeps } from "../pm/workspaceCoupling.js";

export function createPmAgentRouter(deps: PmCouplingDeps = {}) {
  const router = express.Router({ mergeParams: true });
  router.use(requireUser);
  const scope = (req: express.Request) => [
    (req as AuthenticatedRequest).user!.id, String(req.params.id ?? ""),
  ] as const;
  const fail = (res: express.Response, cause: unknown) => {
    const known = cause instanceof McpSkillsError || cause instanceof ProjectDefinitionError;
    res.status(known ? cause.status : 500).json({ error: "Agent operation failed",
      code: known ? cause.code : "internal_error", details: {} });
  };
  router.get("/query", async (req, res) => {
    try { res.json(await queryAgentProject(...scope(req), deps)); } catch (cause) { fail(res, cause); }
  });
  router.get("/audit", (req, res) => {
    try { res.json({ events: agentProposalAudit(...scope(req)) }); } catch (cause) { fail(res, cause); }
  });
  router.post("/preview", async (req, res) => {
    try { res.json({ proposal: await previewAgentProposal(...scope(req), req.body, deps) }); }
    catch (cause) { fail(res, cause); }
  });
  router.post("/confirm", async (req, res) => {
    try { res.json({ receipt: await confirmAgentProposal(...scope(req), req.body ?? {}, deps) }); }
    catch (cause) { fail(res, cause); }
  });
  router.delete("/:proposalId", (req, res) => {
    try { cancelAgentProposal(...scope(req), String(req.params.proposalId)); res.json({ cancelled: true }); }
    catch (cause) { fail(res, cause); }
  });
  return router;
}
