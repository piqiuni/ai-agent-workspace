export type AgentRuntimeErrorCode =
  | "invalid_agent_input"
  | "invalid_agent_budget"
  | "invalid_agent_workspace"
  | "model_tool_calling_unsupported"
  | "token_budget_requires_usage_capabilities"
  | "cost_budget_requires_known_pricing"
  | "workspace_write_requires_isolated_worktree"
  | "run_not_found"
  | "run_busy"
  | "invalid_run_transition"
  | "approval_not_pending"
  | "approval_mismatch"
  | "approval_expired"
  | "approval_already_decided"
  | "parallel_tool_calls_unsupported";

export class AgentRuntimeError extends Error {
  constructor(readonly code: AgentRuntimeErrorCode) {
    super(code);
    this.name = "AgentRuntimeError";
  }
}
