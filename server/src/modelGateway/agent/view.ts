import type {
  AgentRunPublicView,
  AgentRunSnapshot,
} from "./types.js";

export function toAgentRunPublicView(run: AgentRunSnapshot): AgentRunPublicView {
  return Object.freeze({
    id: run.id,
    status: run.status,
    revision: run.revision,
    mode: run.policy.mode,
    workspaceId: run.workspace.id,
    modelId: run.model.modelId,
    modelCalls: run.modelCalls,
    toolCalls: run.toolCalls,
    totalTokens: run.totalTokens,
    knownCostUsd: run.knownCostUsd,
    pendingApproval: run.pendingApproval
      ? Object.freeze({
          id: run.pendingApproval.id,
          toolName: run.pendingApproval.toolName,
          argumentsDigest: run.pendingApproval.argumentsDigest,
          expiresAt: run.pendingApproval.expiresAt,
        })
      : null,
    toolReceipts: Object.freeze(
      run.toolAttempts.map(({ approvalId: _approvalId, ...receipt }) =>
        Object.freeze(receipt),
      ),
    ),
    terminalCode: run.terminal?.code ?? null,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  });
}
