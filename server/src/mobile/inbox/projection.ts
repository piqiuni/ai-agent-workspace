import { createHash } from "node:crypto";
import {
  acpPermissionOptionScope,
  type AcpPendingPermission,
} from "../../providers/acp/types.js";
import type { PendingRequest } from "../../rpc/host-connection.js";
import { classifyServerRequest } from "../../requestInventory.js";
import {
  projectUserInputRequest,
  type UserInputRequest,
} from "../../userInputRequests.js";
import { sanitizeProjectionText } from "../protocol/projectionSanitizer.js";
import { gatewayAttentionId } from "../protocol/sessionProjection.js";
import type {
  MobileInboxAction,
  MobileInboxPermissionOption,
  MobileInboxWireField,
  MobileInboxWireItem,
  MobileInboxWireOption,
} from "./types.js";

const MAX_TITLE = 240;
const MAX_SUMMARY = 2_000;
const MAX_LABEL = 160;
const MAX_OPTIONS = 100;
const MAX_OPTION_LABEL = 160;
const MAX_TEXT_LENGTH = 20_000;
const MAX_FORM_FIELDS = 32;
const MAX_SINGLE_ITEM_BYTES = 40 * 1024;
const WIRE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,160}$/;

const CODEX_DECISION_METHODS: ReadonlySet<string> = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "applyPatchApproval",
  "execCommandApproval",
]);

const SUPPORTED_CODEX_DECISION_METHODS: ReadonlySet<string> = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
]);

export type MobileInboxRawEntry =
  | {
      readonly source: "codex";
      readonly hostId: string;
      readonly hostName: string;
      readonly requestId: string;
      readonly method: string;
      readonly createdAt: number;
      readonly threadId: string | null;
      readonly sessionId: string | null;
      readonly conversationResourceIds: readonly string[];
      readonly taskResourceIds: readonly string[];
      readonly workspaceLabel: string;
      readonly online: boolean;
      readonly request: PendingRequest;
    }
  | {
      readonly source: "acp";
      readonly hostId: string;
      readonly hostName: string;
      readonly requestId: string;
      readonly method: string;
      readonly createdAt: number;
      readonly threadId: string | null;
      readonly sessionId: string | null;
      readonly conversationResourceIds: readonly string[];
      readonly taskResourceIds: readonly string[];
      readonly workspaceLabel: string;
      readonly online: boolean;
      readonly permission: AcpPendingPermission;
    };

export interface ProjectedMobileInboxEntry {
  readonly entry: MobileInboxRawEntry;
  readonly item: MobileInboxWireItem;
  readonly supportedActions: readonly MobileInboxAction[];
}

export function inboxCreatedAt(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function projectInboxEntry(
  entry: MobileInboxRawEntry,
  now: number,
): ProjectedMobileInboxEntry | null {
  const id = gatewayAttentionId(entry.hostId, entry.requestId);
  const hostLabel = safeLabel(entry.hostName, MAX_LABEL, "Host");
  const workspaceLabel = safeLabel(entry.workspaceLabel, MAX_LABEL, "Workspace");
  if (entry.source === "acp") {
    const title = safeLabel(entry.permission.title, MAX_TITLE, "Approval requested");
    const permissionOptions = projectPermissionOptions(entry.permission.options);
    const item = freezeItem({
      id,
      kind: "approval",
      title,
      summary: "An Agent is waiting for a permission decision.",
      sessionId: entry.sessionId,
      workspaceLabel,
      hostLabel,
      createdAt: inboxCreatedAt(entry.createdAt),
      expiresAt: null,
      severity: "warning",
      allowedActions: [],
      requiresConfirmation: true,
      status: "open",
      form: [],
      ...(permissionOptions.length > 0 ? { permissionOptions } : {}),
    });
    return Object.freeze({
      entry,
      item,
      supportedActions:
        permissionOptions.length > 0
          ? (Object.freeze(["select"]) as readonly MobileInboxAction[])
          : Object.freeze([] as MobileInboxAction[]),
    });
  }

  const category = classifyServerRequest(entry.method);
  if (category === "approval" && CODEX_DECISION_METHODS.has(entry.method)) {
    const title =
      entry.method === "item/commandExecution/requestApproval"
        ? "Command approval requested"
        : entry.method === "item/fileChange/requestApproval"
          ? "File change approval requested"
          : "Approval requested";
    const reason =
      typeof entry.request.params.reason === "string"
        ? entry.request.params.reason
        : "";
    const summary = safeSummary(reason, "Review this request in the original session.");
    const item = freezeItem({
      id,
      kind: "approval",
      title,
      summary,
      sessionId: entry.sessionId,
      workspaceLabel,
      hostLabel,
      createdAt: inboxCreatedAt(entry.createdAt),
      expiresAt: null,
      severity: "warning",
      allowedActions: [],
      requiresConfirmation: true,
      status: "open",
      form: [],
    });
    const supportedActions = SUPPORTED_CODEX_DECISION_METHODS.has(entry.method)
      ? (Object.freeze(["approve", "deny"]) as readonly MobileInboxAction[])
      : Object.freeze([] as MobileInboxAction[]);
    return Object.freeze({
      entry,
      item,
      supportedActions,
    });
  }

  if (entry.threadId === null) return null;
  const projected = projectUserInputRequest(entry.request, entry.threadId);
  if (!projected) return null;
  const createdAt = inboxCreatedAt(projected.createdAt || entry.createdAt);
  const expiresAt =
    projected.expiresAt !== null &&
    Number.isSafeInteger(projected.expiresAt) &&
    projected.expiresAt > createdAt
      ? projected.expiresAt
      : null;
  const expired = expiresAt !== null && expiresAt <= now;
  const form = projected.supported ? projectUserInputForm(projected) : [];
  let supported = projected.supported && form.length > 0;
  let item = freezeItem({
    id,
    kind: "user-input",
    title: safeLabel(projected.title, MAX_TITLE, "User input requested"),
    summary: safeSummary(
      projected.summary ?? projected.unsupportedReason ?? "",
      "The Agent is waiting for your input.",
    ),
    sessionId: entry.sessionId,
    workspaceLabel,
    hostLabel,
    createdAt,
    expiresAt,
    severity: "warning",
    allowedActions: [],
    requiresConfirmation: false,
    status: expired ? "expired" : "open",
    form,
  });
  if (Buffer.byteLength(JSON.stringify(item), "utf8") > MAX_SINGLE_ITEM_BYTES) {
    supported = false;
    item = refreezeItem(item, {
      summary: "This request is too large for the mobile Inbox. Use the original session.",
      form: [],
    });
  }
  return Object.freeze({
    entry,
    item,
    supportedActions:
      supported && !expired
        ? (Object.freeze(["respond"]) as readonly MobileInboxAction[])
        : Object.freeze([] as MobileInboxAction[]),
  });
}

export function withInboxActions(
  projected: ProjectedMobileInboxEntry,
  allowedActions: readonly MobileInboxAction[],
): MobileInboxWireItem {
  return Object.freeze({
    ...projected.item,
    allowedActions: Object.freeze([...new Set(allowedActions)]),
  });
}

function projectUserInputForm(
  request: UserInputRequest,
): readonly MobileInboxWireField[] {
  const fields: MobileInboxWireField[] = [];
  for (const field of request.fields.slice(0, MAX_FORM_FIELDS)) {
    if (!WIRE_ID_PATTERN.test(field.id)) return [];
    const label = safeLabel(field.label, MAX_LABEL, field.id);
    if (field.kind === "confirm") {
      fields.push(
        Object.freeze({
          id: field.id,
          label,
          type: "boolean",
          required: field.required,
        }),
      );
      continue;
    }
    if (field.kind === "select" || field.kind === "multiselect") {
      const options = projectOptions(field.options ?? []);
      if (options.length === 0) return [];
      fields.push(
        Object.freeze({
          id: field.id,
          label,
          type: field.kind,
          required: field.required,
          options,
        }),
      );
      continue;
    }
    const limits = field.text;
    fields.push(
      Object.freeze({
        id: field.id,
        label,
        type: limits?.multiline === true && limits.secret !== true ? "textarea" : "text",
        required: field.required,
        maxLength: Math.min(
          MAX_TEXT_LENGTH,
          Math.max(1, limits?.maxLength ?? MAX_TEXT_LENGTH),
        ),
        ...(limits?.secret === true ? { secret: true as const } : {}),
      }),
    );
  }
  return Object.freeze(fields);
}

function projectOptions(
  options: readonly { readonly id: string; readonly label: string }[],
): readonly MobileInboxWireOption[] {
  const output: MobileInboxWireOption[] = [];
  const seen = new Set<string>();
  for (const option of options.slice(0, MAX_OPTIONS)) {
    if (!WIRE_ID_PATTERN.test(option.id) || seen.has(option.id)) continue;
    seen.add(option.id);
    output.push(
      Object.freeze({
        id: option.id,
        label: safeLabel(option.label, MAX_OPTION_LABEL, option.id),
      }),
    );
  }
  return Object.freeze(output);
}

function projectPermissionOptions(
  options: readonly {
    readonly optionId: string;
    readonly name: string;
    readonly kind: string;
    readonly scope?: unknown;
  }[],
): readonly MobileInboxPermissionOption[] {
  const output: MobileInboxPermissionOption[] = [];
  const seen = new Set<string>();
  for (const option of options.slice(0, 20)) {
    if (!WIRE_ID_PATTERN.test(option.optionId) || seen.has(option.optionId)) continue;
    seen.add(option.optionId);
    const kind = /^[A-Za-z0-9._:-]{1,64}$/.test(option.kind) ? option.kind : "other";
    output.push(
      Object.freeze({
        id: option.optionId,
        name: safeLabel(option.name, MAX_LABEL, option.optionId),
        kind,
        scope: acpPermissionOptionScope(kind, option.scope),
      }),
    );
  }
  return Object.freeze(output);
}

function freezeItem(
  item: Omit<MobileInboxWireItem, "revision">,
): MobileInboxWireItem {
  const revision = inboxRevision(item);
  return Object.freeze({ ...item, revision });
}

function refreezeItem(
  item: MobileInboxWireItem,
  changes: Partial<Omit<MobileInboxWireItem, "id" | "revision">>,
): MobileInboxWireItem {
  const { revision: _revision, ...base } = item;
  return freezeItem({ ...base, ...changes });
}

function inboxRevision(item: Omit<MobileInboxWireItem, "revision">): number {
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        id: item.id,
        kind: item.kind,
        title: item.title,
        summary: item.summary,
        sessionId: item.sessionId,
        workspaceLabel: item.workspaceLabel,
        hostLabel: item.hostLabel,
        createdAt: item.createdAt,
        expiresAt: item.expiresAt,
        severity: item.severity,
        requiresConfirmation: item.requiresConfirmation,
        status: item.status,
        form: item.form,
        permissionOptions: item.permissionOptions ?? [],
      }),
      "utf8",
    )
    .digest();
  return (digest.readUInt32BE(0) % 2_147_483_646) + 1;
}

function safeLabel(value: string, maxLength: number, fallback: string): string {
  const clean = singleLine(sanitizeProjectionText(value)).slice(0, maxLength);
  return clean || fallback;
}

function safeSummary(value: string, fallback: string): string {
  const clean = singleLine(sanitizeProjectionText(value)).slice(0, MAX_SUMMARY);
  return clean || fallback;
}

function singleLine(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
