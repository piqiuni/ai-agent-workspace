import crypto from "node:crypto";
import { defaultGhRunner, type GhCommandRunner } from "./githubCapabilities.js";
import { assertAllowedGhArgs } from "./githubGhAdapter.js";
import { McpSkillsError } from "../mcpSkills/fsFence.js";

export interface ProjectField {
  id: string; name: string; type: string;
  options?: Array<{ id: string; name: string }>;
}
export interface FieldMapping {
  fieldId: string;
  value: string;
  previousValue: string | null;
}
function mappingState(field: ProjectField | undefined, mapping: FieldMapping, complete: boolean): string {
  if (!field) return complete ? "field_deleted" : "unknown_field";
  if (field.options) {
    if (!field.options.some(option => option.id === mapping.value)) return "invalid_option";
  } else {
    if (!["TEXT", "NUMBER", "DATE"].includes(field.type)) return "unsupported_type";
    if (field.type === "NUMBER" && (!mapping.value.trim() || !Number.isFinite(Number(mapping.value)))) return "invalid_value";
    if (field.type === "DATE") {
      const date = new Date(`${mapping.value}T00:00:00.000Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(mapping.value) || !Number.isFinite(date.getTime())
        || date.toISOString().slice(0, 10) !== mapping.value) return "invalid_value";
    }
  }
  return mapping.value === mapping.previousValue ? "unchanged" : "would_change";
}
export interface ProjectItemSnapshot {
  repository: string; issueUrl: string; itemId: string | null;
  values: Record<string, unknown>; complete: boolean; diagnostics: string[];
}
/** Match repository-qualified Issue URLs, never an Issue number or display title. */
export async function readProjectItemSnapshot(owner: string, number: number, repository: string, issueUrl: string,
  runner: GhCommandRunner = defaultGhRunner): Promise<ProjectItemSnapshot> {
  if (!/^[A-Za-z0-9_-]+$/.test(owner) || !Number.isSafeInteger(number) || number < 1
    || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)
    || !issueUrl.toLowerCase().startsWith(`https://github.com/${repository}/issues/`.toLowerCase())
    || !/\/issues\/[1-9]\d*$/.test(issueUrl)) throw new McpSkillsError("Invalid Project item identity", 400, "validation_failed");
  const result: ProjectItemSnapshot = { repository, issueUrl, itemId: null, values: {}, complete: false, diagnostics: [] };
  const args = ["project", "item-list", String(number), "--owner", owner, "--format", "json", "--limit", "1000"];
  assertAllowedGhArgs(args);
  try {
    const read = await runner(args);
    if (read.exitCode !== 0) {
      result.diagnostics.push(/rate.?limit|429/i.test(read.stderr) ? "rate_limited" : "permission_denied");
      return result;
    }
    const snapshot = JSON.parse(read.stdout) as { items?: Array<Record<string, unknown>>; totalCount?: number };
    if (!Array.isArray(snapshot.items)) throw new Error("Invalid item snapshot");
    result.complete = Number.isSafeInteger(snapshot.totalCount) && snapshot.totalCount === snapshot.items.length;
    if (!result.complete) result.diagnostics.push("incomplete_snapshot");
    const matches = snapshot.items.filter(item => {
      const content = item.content as { url?: unknown } | undefined;
      return typeof content?.url === "string" && content.url.toLowerCase() === issueUrl.toLowerCase();
    });
    if (matches.length !== 1 || typeof matches[0]?.id !== "string") {
      result.diagnostics.push(matches.length > 1 ? "ambiguous_item" : result.complete ? "item_missing" : "item_unknown");
      return result;
    }
    result.itemId = matches[0].id;
    const { id: _id, content: _content, ...values } = matches[0];
    result.values = values;
    // gh exposes field display names here; field IDs still require explicit binding.
    result.diagnostics.push("field_ids_unverified");
  } catch { result.diagnostics.push("invalid_snapshot"); }
  return result;
}
export async function previewProjectFieldMapping(owner: string, number: number, mappings: readonly FieldMapping[],
  options: { runner?: GhCommandRunner; now?: number; sampledAt?: number; writable?: boolean } = {}) {
  if (!/^[A-Za-z0-9_-]+$/.test(owner) || !Number.isSafeInteger(number) || number < 1) {
    throw new McpSkillsError("Invalid Project identity", 400, "validation_failed");
  }
  const now = options.now ?? Date.now();
  const sampledAt = options.sampledAt ?? now;
  const args = ["project", "field-list", String(number), "--owner", owner, "--format", "json", "--limit", "1000"];
  assertAllowedGhArgs(args);
  let read;
  let transportFailed = false;
  try { read = await (options.runner ?? defaultGhRunner)(args); }
  catch { transportFailed = true; read = { exitCode: 1, stdout: "", stderr: "" }; }
  const unavailable = read.exitCode !== 0;
  let fields: ProjectField[] = [];
  let complete = false;
  let malformed = false;
  if (!unavailable) {
    try {
      const snapshot = JSON.parse(read.stdout) as { fields?: unknown; totalCount?: unknown };
      if (!Array.isArray(snapshot.fields) || snapshot.fields.some(field => !field
        || typeof field.id !== "string" || typeof field.name !== "string" || typeof field.type !== "string"
        || (field.options !== undefined && (!Array.isArray(field.options)
          || field.options.some((option: { id?: unknown; name?: unknown }) => !option
            || typeof option.id !== "string" || typeof option.name !== "string"))))) throw new Error("Malformed fields");
      fields = snapshot.fields as ProjectField[];
      complete = Number.isSafeInteger(snapshot.totalCount) && snapshot.totalCount === fields.length;
    } catch { malformed = true; }
  }
  const diagnostics: string[] = [];
  if (unavailable) diagnostics.push(transportFailed ? "unavailable"
    : /rate.?limit|429/i.test(read.stderr) ? "rate_limited" : "permission_denied");
  if (malformed) diagnostics.push("invalid_snapshot");
  if (!unavailable && !complete) diagnostics.push("incomplete_snapshot");
  if (now - sampledAt > 30_000 || sampledAt > now) diagnostics.push("stale_snapshot");
  diagnostics.push(options.writable === true ? "write_permission_unverified" : "read_only");
  if (mappings.length) diagnostics.push("current_values_unverified");
  const changes = mappings.map(mapping => {
    const field = fields.find(entry => entry.id === mapping.fieldId);
    const state = mappingState(field, mapping, complete);
    return { ...mapping, state };
  });
  const digest = crypto.createHash("sha256").update(JSON.stringify([owner, number, sampledAt, fields, mappings])).digest("hex");
  return { owner, number, sampledAt, fields, changes, diagnostics, digest, complete, writes: false as const };
}

/** Bind the diff to a freshly read item; caller previous values are never authoritative. */
export async function previewIssueProjectFields(owner: string, number: number, repository: string, issueUrl: string,
  mappings: readonly Omit<FieldMapping, "previousValue">[], options: { runner?: GhCommandRunner; now?: number } = {}) {
  const item = await readProjectItemSnapshot(owner, number, repository, issueUrl, options.runner);
  const initial = await previewProjectFieldMapping(owner, number, [], options);
  const diagnostics = [...initial.diagnostics, ...item.diagnostics.filter(value => value !== "field_ids_unverified")];
  const bound = mappings.map(mapping => {
    const field = initial.fields.find(value => value.id === mapping.fieldId);
    const unambiguous = field && initial.fields.filter(value => value.name === field.name).length === 1;
    const raw = unambiguous ? item.values[field.name.toLowerCase()] ?? item.values[field.name] : undefined;
    const option = typeof raw === "string" ? field?.options?.find(value => value.name === raw) : undefined;
    const previousValue = option?.id ?? (typeof raw === "string" || typeof raw === "number" ? String(raw) : null);
    const verified = item.complete && item.itemId !== null && initial.complete && unambiguous
      && (raw !== undefined || Object.hasOwn(item.values, field.name.toLowerCase()) || Object.hasOwn(item.values, field.name));
    const typedState = mappingState(field, { ...mapping, previousValue }, initial.complete);
    return { ...mapping, previousValue, state: ["would_change", "unchanged"].includes(typedState) && !verified
      ? "current_value_unknown" : typedState };
  });
  const digest = crypto.createHash("sha256").update(JSON.stringify({
    owner, number, repository: repository.toLowerCase(), issueUrl: issueUrl.toLowerCase(),
    sampledAt: initial.sampledAt, item, fields: initial.fields, bound,
  })).digest("hex");
  return { ...initial, repository, issueUrl, itemId: item.itemId, changes: bound,
    diagnostics: [...new Set(diagnostics)], digest, writes: false as const };
}
