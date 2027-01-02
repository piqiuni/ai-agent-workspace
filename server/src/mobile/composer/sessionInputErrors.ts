import type { ProtocolErrorCode } from "@sovrel/mobile-contracts";

import { InputWriteError } from "../../codexInput.js";
import { AcpProviderError } from "../../providers/acp.js";
import { LocalAgyResumeError } from "../../providers/agy/localResume.js";
import { LocalClaudeResumeError } from "../../providers/claude/localResume.js";
import { CodexCommandRunnerUnavailableError } from "../../providers/codex/commandRunnerCapability.js";
import type { ResolvedSessionAttachments } from "../../sessions/inputAttachments.js";
import { TurnLeaseBusyError } from "../../sessions/turnLease.js";
import type { SessionInputFailure } from "./sessionInputTypes.js";

export interface InputError {
  readonly status: number;
  readonly error: string;
  readonly code: string;
}

export class SessionInputPreconditionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SessionInputPreconditionError";
  }
}

export function failure(
  error: Omit<InputError, "ok">,
  extra: {
    readonly operationId?: string;
    readonly protocolCode?: ProtocolErrorCode;
    readonly protocolMessageKey?: string;
    readonly responseBody?: Record<string, unknown>;
  } = {},
): SessionInputFailure {
  return {
    ok: false,
    ...error,
    ...(extra.operationId ? { operationId: extra.operationId } : {}),
    ...(extra.protocolCode ? { protocolCode: extra.protocolCode } : {}),
    ...(extra.protocolMessageKey
      ? { protocolMessageKey: extra.protocolMessageKey }
      : {}),
    ...(extra.responseBody ? { responseBody: extra.responseBody } : {}),
  };
}

export function attachmentFailure(
  error: ResolvedSessionAttachments["error"],
): SessionInputFailure | null {
  if (!error) return null;
  const protocolCode: ProtocolErrorCode =
    error.status === 404
      ? "not_found"
      : error.status === 409
        ? "provider_unsupported"
        : "invalid_params";
  return failure(error, { protocolCode });
}

export function inputFailure(error: unknown): SessionInputFailure {
  if (error instanceof SessionInputPreconditionError) {
    return failure(
      { status: error.status, error: error.message, code: error.code },
      { protocolCode: "conflict" },
    );
  }
  if (error instanceof CodexCommandRunnerUnavailableError) {
    return failure(
      { status: error.status, error: error.message, code: error.code },
      {
        protocolCode: "provider_unsupported",
        responseBody: error.toHttpBody(),
      },
    );
  }
  if (error instanceof TurnLeaseBusyError) {
    return failure(
      {
        status: error.status,
        error: error.message,
        code: error.code,
      },
      {
        protocolCode: "conflict",
        protocolMessageKey: "mobile.error.session_busy",
        responseBody: error.toHttpBody() as unknown as Record<string, unknown>,
      },
    );
  }
  if (error instanceof InputWriteError) {
    return failure(
      {
        status: 409,
        error: error.message,
        code: error.code,
      },
      {
        ...(error.operationId ? { operationId: error.operationId } : {}),
        protocolCode:
          error.code === "operation_outcome_unknown"
            ? "operation_outcome_unknown"
            : "conflict",
      },
    );
  }
  if (error instanceof AcpProviderError) {
    return failure(
      { status: error.status, error: error.message, code: error.code },
      { protocolCode: "upstream_failed" },
    );
  }
  if (error instanceof LocalAgyResumeError) {
    return failure(
      { status: error.status, error: error.message, code: error.code },
      {
        protocolCode:
          error.status === 400 || error.status === 404 || error.status === 409
            ? "conflict"
            : "upstream_failed",
      },
    );
  }
  if (error instanceof LocalClaudeResumeError) {
    return failure(
      { status: error.status, error: error.message, code: error.code },
      {
        protocolCode:
          error.status === 400 || error.status === 404 || error.status === 409
            ? "conflict"
            : "upstream_failed",
      },
    );
  }
  return failure(
    {
      status: 502,
      error: error instanceof Error ? error.message : "session input failed",
      code: "upstream_failed",
    },
    { protocolCode: "upstream_failed" },
  );
}

export function permissionPolicies(permission: string): {
  approvalPolicy?: string;
  sandboxPolicy?: Record<string, unknown>;
} {
  if (permission === "full") {
    return { approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } };
  }
  if (permission === "workspace") {
    return {
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "workspaceWrite", networkAccess: false },
    };
  }
  if (permission === "readonly") {
    return { approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly" } };
  }
  return {};
}

export function codexRuntimePermissionForSessionInput(
  permission: string,
): "default" | "readonly" | "workspace" | "full" {
  return permission === "readonly" || permission === "workspace" || permission === "full"
    ? permission
    : "default";
}
