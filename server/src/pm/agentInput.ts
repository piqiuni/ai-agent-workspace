import { PROVIDER_IDS } from "../contracts.js";
import { McpSkillsError } from "../mcpSkills/fsFence.js";
import type { PmAgentAction, PmAgentIntent, PmAgentProposalInput } from "./agentTypes.js";
import { WORK_ITEM_PRIORITIES } from "./types.js";

export const PM_AGENT_INTENTS: readonly PmAgentIntent[] =
  ["goals", "dependencies", "breakdown", "schedule", "acceptance", "retrospective", "document"];
const fail = (): never => { throw new McpSkillsError("Invalid bounded Agent proposal", 400, "validation_failed"); };
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : fail();
const text = (value: unknown, max: number): string =>
  typeof value === "string" && value.trim() && value.length <= max ? value : fail();
const strings = (value: unknown): string[] => Array.isArray(value) && value.length <= 50
  ? value.map(entry => text(entry, 512)) : fail();
function keys(value: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(value).some(key => !allowed.includes(key))) fail();
}

export function normalizeAgentInput(value: unknown): PmAgentProposalInput {
  const input = object(value);
  keys(input, ["provider", "intent", "actions"]);
  if (!(PROVIDER_IDS as readonly unknown[]).includes(input.provider) ||
    !(PM_AGENT_INTENTS as readonly unknown[]).includes(input.intent) ||
    !Array.isArray(input.actions) || input.actions.length < 1 || input.actions.length > 20) fail();
  const actions: PmAgentAction[] = (input.actions as unknown[]).map(raw => {
    const action = object(raw);
    if (action.kind === "create") {
      keys(action, ["kind", "input"]);
      const item = object(action.input);
      keys(item, ["title", "body", "ownerFiles", "dependsOn", "dod"]);
      return { kind: "create", input: { title: text(item.title, 300), type: "task", status: "inbox",
        ...(item.body === undefined ? {} : { body: text(item.body, 32000) }),
        ownerFiles: item.ownerFiles === undefined ? [] : strings(item.ownerFiles),
        dependsOn: item.dependsOn === undefined ? [] : strings(item.dependsOn),
        dod: item.dod === undefined ? [] : strings(item.dod).map(entry => ({ text: entry, checked: false })),
      } };
    }
    if (action.kind === "update") {
      keys(action, ["kind", "ref", "patch"]);
      const patch = object(action.patch);
      keys(patch, ["startDate", "dueDate", "estimateMinutes", "priority"]);
      if (!Object.keys(patch).length) fail();
      for (const name of ["startDate", "dueDate"]) {
        if (patch[name] !== undefined && patch[name] !== null &&
          (typeof patch[name] !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(patch[name] as string))) fail();
      }
      if (patch.priority !== undefined && !(WORK_ITEM_PRIORITIES as readonly unknown[]).includes(patch.priority)) fail();
      if (patch.estimateMinutes !== undefined && patch.estimateMinutes !== null &&
        (!Number.isSafeInteger(patch.estimateMinutes) || Number(patch.estimateMinutes) < 0)) fail();
      return { kind: "update", ref: text(action.ref, 256), patch };
    }
    if (action.kind === "prepare-work") {
      keys(action, ["kind", "ref", "mode"]);
      if (!["primary", "worktree"].includes(String(action.mode))) fail();
      return { kind: "prepare-work", ref: text(action.ref, 256), mode: action.mode as "primary" | "worktree" };
    }
    if (action.kind === "document-proposal") {
      keys(action, ["kind", "path", "after"]);
      const relative = text(action.path, 512);
      if (!/^[A-Za-z0-9_.\-/]+\.md$/.test(relative) || relative.split("/").some(part => !part || part === ".." || part === ".")) fail();
      return { kind: "document-proposal", path: relative, before: null, after: text(action.after, 64000) };
    }
    return fail();
  });
  if (Buffer.byteLength(JSON.stringify(actions)) > 128000) fail();
  const targets = actions.filter(action => "ref" in action).map(action => action.ref);
  if (new Set(targets).size !== targets.length) fail();
  return { provider: input.provider as PmAgentProposalInput["provider"],
    intent: input.intent as PmAgentIntent, actions };
}
