import { parseStrictJson } from "@sovrel/mobile-contracts";
import type {
  AgentToolKind,
  AgentToolName,
  AgentValidatedToolArguments,
  ResolvedAgentRunPolicy,
} from "./types.js";

export const AGENT_TOOL_VERSION = "1" as const;
export const AGENT_MAX_TOOL_ARGUMENT_CHARS = 262_144;

export interface AgentToolMetadata {
  readonly name: AgentToolName;
  readonly version: typeof AGENT_TOOL_VERSION;
  readonly kind: AgentToolKind;
  readonly approvalRequired: boolean;
}

const TOOL_METADATA: Readonly<Record<AgentToolName, AgentToolMetadata>> = Object.freeze({
  workspace_list: Object.freeze({
    name: "workspace_list",
    version: AGENT_TOOL_VERSION,
    kind: "read",
    approvalRequired: false,
  }),
  workspace_read: Object.freeze({
    name: "workspace_read",
    version: AGENT_TOOL_VERSION,
    kind: "read",
    approvalRequired: false,
  }),
  workspace_search: Object.freeze({
    name: "workspace_search",
    version: AGENT_TOOL_VERSION,
    kind: "read",
    approvalRequired: false,
  }),
  workspace_write: Object.freeze({
    name: "workspace_write",
    version: AGENT_TOOL_VERSION,
    kind: "write",
    approvalRequired: true,
  }),
  run_validation: Object.freeze({
    name: "run_validation",
    version: AGENT_TOOL_VERSION,
    kind: "command",
    approvalRequired: true,
  }),
});

const TOOL_DEFINITIONS = Object.freeze({
  workspace_list: Object.freeze({
    type: "function" as const,
    function: Object.freeze({
      name: "workspace_list",
      description: "List bounded entries under a verified workspace-relative directory.",
      parameters: Object.freeze({
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string", description: "Canonical workspace-relative POSIX path." },
          limit: { type: "integer", minimum: 1, maximum: 200 },
        },
      }),
    }),
  }),
  workspace_read: Object.freeze({
    type: "function" as const,
    function: Object.freeze({
      name: "workspace_read",
      description: "Read a bounded text file from the verified workspace.",
      parameters: Object.freeze({
        type: "object",
        additionalProperties: false,
        required: ["path"],
        properties: {
          path: { type: "string" },
          maxBytes: { type: "integer", minimum: 1, maximum: 65_536 },
        },
      }),
    }),
  }),
  workspace_search: Object.freeze({
    type: "function" as const,
    function: Object.freeze({
      name: "workspace_search",
      description: "Search bounded text matches in the verified workspace.",
      parameters: Object.freeze({
        type: "object",
        additionalProperties: false,
        required: ["query"],
        properties: {
          query: { type: "string", minLength: 1, maxLength: 256 },
          path: { type: "string" },
          maxResults: { type: "integer", minimum: 1, maximum: 100 },
        },
      }),
    }),
  }),
  workspace_write: Object.freeze({
    type: "function" as const,
    function: Object.freeze({
      name: "workspace_write",
      description:
        "Propose a bounded text-file write in an explicitly approved isolated worktree.",
      parameters: Object.freeze({
        type: "object",
        additionalProperties: false,
        required: ["path", "content"],
        properties: {
          path: { type: "string" },
          content: { type: "string", maxLength: 262_144 },
        },
      }),
    }),
  }),
  run_validation: Object.freeze({
    type: "function" as const,
    function: Object.freeze({
      name: "run_validation",
      description: "Request one owner-configured validation check in an isolated worktree.",
      parameters: Object.freeze({
        type: "object",
        additionalProperties: false,
        required: ["check"],
        properties: {
          check: { type: "string", pattern: "^[a-z0-9][a-z0-9:._-]{0,63}$" },
          timeoutSeconds: { type: "integer", minimum: 1, maximum: 300 },
        },
      }),
    }),
  }),
});

export class AgentToolArgumentError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "AgentToolArgumentError";
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function rejectUnknownKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw new AgentToolArgumentError("tool_argument_unknown_field");
  }
}

function readBoundedString(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number,
): string {
  if (typeof value !== "string") throw new AgentToolArgumentError("tool_argument_type_invalid");
  if (value.length < minimum || value.length > maximum) {
    throw new AgentToolArgumentError(`${field}_length_invalid`);
  }
  if (/[\u0000-\u001f\u007f]/u.test(value)) {
    throw new AgentToolArgumentError(`${field}_control_character`);
  }
  return value;
}

function readOptionalInteger(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new AgentToolArgumentError(`${field}_invalid`);
  }
  return value;
}

const WINDOWS_RESERVED_NAME =
  /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;

/**
 * Model arguments are portable POSIX-relative paths. They are never resolved
 * against a host filesystem here; the injected executor receives only this
 * validated relative form and the run's fixed workspace authority.
 */
export function validateRelativeWorkspacePath(value: unknown, field = "path"): string {
  if (typeof value !== "string") throw new AgentToolArgumentError(`${field}_type_invalid`);
  if (value.length < 1 || value.length > 512) {
    throw new AgentToolArgumentError(`${field}_length_invalid`);
  }
  if (
    value !== value.normalize("NFC") ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.includes("\\") ||
    value.includes(":") ||
    value.includes("%")
  ) {
    throw new AgentToolArgumentError(`${field}_not_relative`);
  }
  const segments = value.split("/");
  for (const segment of segments) {
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.endsWith(".") ||
      segment.endsWith(" ") ||
      /[<>:"|?*]/u.test(segment) ||
      WINDOWS_RESERVED_NAME.test(segment)
    ) {
      throw new AgentToolArgumentError(`${field}_segment_invalid`);
    }
  }
  return segments.join("/");
}

function validateListArguments(record: Record<string, unknown>): AgentValidatedToolArguments {
  rejectUnknownKeys(record, ["path", "limit"]);
  return Object.freeze({
    name: "workspace_list",
    path: record.path === undefined ? undefined : validateRelativeWorkspacePath(record.path),
    limit: readOptionalInteger(record.limit, "limit", 1, 200),
  });
}

function validateReadArguments(record: Record<string, unknown>): AgentValidatedToolArguments {
  rejectUnknownKeys(record, ["path", "maxBytes"]);
  return Object.freeze({
    name: "workspace_read",
    path: validateRelativeWorkspacePath(record.path),
    maxBytes: readOptionalInteger(record.maxBytes, "maxBytes", 1, 65_536),
  });
}

function validateSearchArguments(record: Record<string, unknown>): AgentValidatedToolArguments {
  rejectUnknownKeys(record, ["query", "path", "maxResults"]);
  const query = readBoundedString(record.query, "query", 1, 256).trim();
  if (!query) throw new AgentToolArgumentError("query_length_invalid");
  return Object.freeze({
    name: "workspace_search",
    query,
    path: record.path === undefined ? undefined : validateRelativeWorkspacePath(record.path),
    maxResults: readOptionalInteger(record.maxResults, "maxResults", 1, 100),
  });
}

function validateWriteArguments(record: Record<string, unknown>): AgentValidatedToolArguments {
  rejectUnknownKeys(record, ["path", "content"]);
  const content = readBoundedString(record.content, "content", 0, 262_144);
  return Object.freeze({
    name: "workspace_write",
    path: validateRelativeWorkspacePath(record.path),
    content,
  });
}

function validateCommandArguments(
  record: Record<string, unknown>,
  policy: ResolvedAgentRunPolicy,
): AgentValidatedToolArguments {
  rejectUnknownKeys(record, ["check", "timeoutSeconds"]);
  const check = readBoundedString(record.check, "check", 1, 64);
  if (!/^[a-z0-9][a-z0-9:._-]{0,63}$/u.test(check) || !policy.allowedChecks.includes(check)) {
    throw new AgentToolArgumentError("validation_check_not_allowed");
  }
  return Object.freeze({
    name: "run_validation",
    check,
    timeoutSeconds: readOptionalInteger(record.timeoutSeconds, "timeoutSeconds", 1, 300),
  });
}

export function toolMetadata(name: AgentToolName): AgentToolMetadata {
  return TOOL_METADATA[name];
}

export function isAgentToolName(value: string): value is AgentToolName {
  return Object.hasOwn(TOOL_METADATA, value);
}

export function availableAgentToolDefinitions(
  policy: ResolvedAgentRunPolicy,
): readonly (typeof TOOL_DEFINITIONS)[AgentToolName][] {
  const names: AgentToolName[] = ["workspace_list", "workspace_read", "workspace_search"];
  if (policy.mode === "workspace-write") {
    names.push("workspace_write");
    if (policy.allowedChecks.length > 0) names.push("run_validation");
  }
  return Object.freeze(names.map((name) => TOOL_DEFINITIONS[name]));
}

export function validateAgentToolArguments(
  name: AgentToolName,
  argumentsJson: string,
  policy: ResolvedAgentRunPolicy,
): AgentValidatedToolArguments {
  if (argumentsJson.length > AGENT_MAX_TOOL_ARGUMENT_CHARS) {
    throw new AgentToolArgumentError("tool_arguments_too_large");
  }
  let parsed: unknown;
  try {
    parsed = parseStrictJson(argumentsJson, {
      maxChars: AGENT_MAX_TOOL_ARGUMENT_CHARS,
      maxDepth: 8,
      maxStringLength: 262_144,
    });
  } catch {
    throw new AgentToolArgumentError("tool_arguments_invalid_json");
  }
  if (!isPlainRecord(parsed)) {
    throw new AgentToolArgumentError("tool_arguments_not_object");
  }
  switch (name) {
    case "workspace_list":
      return validateListArguments(parsed);
    case "workspace_read":
      return validateReadArguments(parsed);
    case "workspace_search":
      return validateSearchArguments(parsed);
    case "workspace_write":
      return validateWriteArguments(parsed);
    case "run_validation":
      return validateCommandArguments(parsed, policy);
  }
}
