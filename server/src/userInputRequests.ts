import type { PendingRequest } from "./rpc/host-connection.js";

/**
 * Versioned projection over Provider user-input requests. The Hub never trusts
 * Provider HTML or arbitrary form actions; only the bounded field kinds below
 * are rendered and submitted.
 */
export const USER_INPUT_SCHEMA_VERSION = 1;

export type UserInputFieldKind = "confirm" | "select" | "multiselect" | "text";
export type UserInputRequestKind = UserInputFieldKind | "form";

export interface UserInputOption {
  id: string;
  label: string;
  description: string | null;
}

export interface UserInputTextField {
  multiline: boolean;
  minLength: number;
  maxLength: number;
  placeholder: string | null;
  secret: boolean;
  valueType: "string" | "number";
  minimum: number | null;
  maximum: number | null;
}

export interface UserInputField {
  id: string;
  kind: UserInputFieldKind;
  label: string;
  description: string | null;
  required: boolean;
  options: UserInputOption[] | null;
  text: UserInputTextField | null;
  allowOther: boolean;
  defaultValue: boolean | string | string[] | number | null;
}

export interface UserInputRequest {
  schemaVersion: 1;
  requestId: string;
  hostId: string;
  sessionId: string;
  providerId: "codex";
  sourceMethod: "item/tool/requestUserInput" | "mcpServer/elicitation/request";
  kind: UserInputRequestKind;
  title: string;
  summary: string | null;
  fields: UserInputField[];
  required: boolean;
  createdAt: number;
  expiresAt: number | null;
  supported: boolean;
  unsupportedReason: string | null;
}

export interface UserInputFieldAnswer {
  confirmed?: boolean;
  selectedIds?: string[];
  text?: string;
}

export interface UserInputResponse {
  requestId: string;
  decision: "submit" | "cancel";
  answers: Record<string, UserInputFieldAnswer>;
}

export type UserInputErrorCode =
  | "validation_failed"
  | "unsupported_request"
  | "unsupported_schema"
  | "unsupported_cancel"
  | "stale"
  | "session_mismatch"
  | "host_offline"
  | "conflict";

export class UserInputError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: UserInputErrorCode,
  ) {
    super(message);
    this.name = "UserInputError";
  }
}

const MAX_FIELDS = 16;
const MAX_OPTIONS = 20;
const MAX_LABEL = 240;
const MAX_SUMMARY = 2_000;
const MAX_TEXT = 8_000;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown, max = MAX_SUMMARY): string | null {
  if (typeof value !== "string") return null;
  const clean = value
    .replace(/\u0000/g, "")
    .replace(/[\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .trim();
  return clean ? clean.slice(0, max) : null;
}

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function boundedInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = number(value);
  if (parsed === null) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(parsed)));
}

function safeId(value: unknown, fallback: string): string {
  const raw = text(value, 160);
  if (!raw || !/^[A-Za-z0-9_.:-]+$/.test(raw)) return fallback;
  return raw;
}

function baseRequest(request: PendingRequest, sessionId: string): Omit<
  UserInputRequest,
  "kind" | "title" | "summary" | "fields" | "supported" | "unsupportedReason"
> {
  const at = number(request.at) ?? 0;
  return {
    schemaVersion: USER_INPUT_SCHEMA_VERSION,
    requestId: String(request.id),
    hostId: request.hostId,
    sessionId,
    providerId: "codex",
    sourceMethod: request.method as UserInputRequest["sourceMethod"],
    required: true,
    createdAt: at,
    expiresAt: null,
  };
}

function unsupported(
  request: PendingRequest,
  sessionId: string,
  reason: string,
): UserInputRequest {
  return {
    ...baseRequest(request, sessionId),
    kind: "form",
    title: "User input required",
    summary: reason,
    fields: [],
    supported: false,
    unsupportedReason: reason,
  };
}

function codexField(
  raw: Record<string, unknown>,
  index: number,
): UserInputField {
  const id = safeId(raw.id, `question-${index + 1}`);
  const header = text(raw.header, MAX_LABEL) ?? `Question ${index + 1}`;
  const question = text(raw.question, MAX_SUMMARY) ?? header;
  const optionsRaw = Array.isArray(raw.options) ? raw.options : [];
  if (optionsRaw.length > MAX_OPTIONS) {
    throw new UserInputError("Too many options in user-input request", 409, "unsupported_schema");
  }
  const options = optionsRaw.flatMap((entry, optionIndex) => {
    const option = record(entry);
    const label = option ? text(option.label, MAX_LABEL) : null;
    if (!label) return [];
    return [{
      id: `option-${optionIndex + 1}`,
      label,
      description: option ? text(option.description, MAX_SUMMARY) : null,
    }];
  });
  const secret = raw.isSecret === true;
  const allowOther = raw.isOther === true;
  if (options.length > 0) {
    return {
      id,
      kind: "select",
      label: header,
      description: question,
      required: true,
      options,
      text: allowOther
        ? {
            multiline: false,
            minLength: 0,
            maxLength: MAX_TEXT,
            placeholder: null,
            secret,
            valueType: "string",
            minimum: null,
            maximum: null,
          }
        : null,
      allowOther,
      defaultValue: null,
    };
  }
  return {
    id,
    kind: "text",
    label: header,
    description: question,
    required: true,
    options: null,
    text: {
      multiline: true,
      minLength: 0,
      maxLength: MAX_TEXT,
      placeholder: null,
      secret,
      valueType: "string",
      minimum: null,
      maximum: null,
    },
    allowOther: false,
    defaultValue: null,
  };
}

function projectCodex(request: PendingRequest, params: Record<string, unknown>, sessionId: string): UserInputRequest {
  const questions = Array.isArray(params.questions) ? params.questions : [];
  if (questions.length === 0 || questions.length > MAX_FIELDS) {
    throw new UserInputError("Unsupported Codex user-input question count", 409, "unsupported_schema");
  }
  const fields: UserInputField[] = [];
  for (let index = 0; index < questions.length; index += 1) {
    const question = record(questions[index]);
    if (!question) {
      throw new UserInputError("Malformed Codex user-input question", 409, "unsupported_schema");
    }
    fields.push(codexField(question, index));
  }
  const first = fields[0]!;
  const base = baseRequest(request, sessionId);
  const autoResolutionMs = number(params.autoResolutionMs);
  return {
    ...base,
    kind: fields.length > 1 ? "form" : first.kind,
    title: first.label,
    summary: first.description,
    fields,
    required: params.isBlocking !== false,
    expiresAt:
      autoResolutionMs !== null && autoResolutionMs > 0
        ? base.createdAt + Math.min(autoResolutionMs, 24 * 60 * 60 * 1_000)
        : null,
    supported: true,
    unsupportedReason: null,
  };
}

function mcpOptions(raw: Record<string, unknown>): UserInputOption[] | null {
  const direct = Array.isArray(raw.enum)
    ? raw.enum.flatMap((value, index) => {
        const label = text(value, MAX_LABEL);
        return label
          ? [{ id: label, label, description: null }]
          : [];
      })
    : null;
  if (direct && direct.length > 0) return direct.slice(0, MAX_OPTIONS);
  const listed = Array.isArray(raw.oneOf)
    ? raw.oneOf
    : Array.isArray(raw.anyOf)
      ? raw.anyOf
      : null;
  if (!listed) return null;
  const options = listed.flatMap((entry) => {
    const option = record(entry);
    const id = option ? text(option.const, MAX_LABEL) : null;
    const label = option ? text(option.title, MAX_LABEL) : null;
    return id && label ? [{ id, label, description: null }] : [];
  });
  return options.length > 0 ? options.slice(0, MAX_OPTIONS) : null;
}

function mcpField(
  id: string,
  raw: Record<string, unknown>,
  required: boolean,
): UserInputField {
  const label = text(raw.title, MAX_LABEL) ?? id;
  const description = text(raw.description, MAX_SUMMARY);
  const type = text(raw.type, 32);
  if (type === "array") {
    const items = record(raw.items);
    if (!items || text(items.type, 32) !== "string") {
      throw new UserInputError("Unsupported MCP array field", 409, "unsupported_schema");
    }
    const options = mcpOptions(items);
    if (!options) {
      throw new UserInputError("Unsupported MCP array field", 409, "unsupported_schema");
    }
    const defaultValues = Array.isArray(raw.default)
      ? raw.default.filter((entry): entry is string => typeof entry === "string").slice(0, MAX_OPTIONS)
      : null;
    return {
      id,
      kind: "multiselect",
      label,
      description,
      required,
      options,
      text: null,
      allowOther: false,
      defaultValue: defaultValues,
    };
  }
  if (type === "boolean") {
    return {
      id,
      kind: "confirm",
      label,
      description,
      required,
      options: null,
      text: null,
      allowOther: false,
      defaultValue: raw.default === true ? true : raw.default === false ? false : null,
    };
  }
  const options = mcpOptions(raw);
  if (options) {
    return {
      id,
      kind: "select",
      label,
      description,
      required,
      options,
      text: null,
      allowOther: false,
      defaultValue: typeof raw.default === "string" ? raw.default : null,
    };
  }
  if (type !== "string" && type !== "number" && type !== "integer") {
    throw new UserInputError("Unsupported MCP field type", 409, "unsupported_schema");
  }
  const numeric = type === "number" || type === "integer";
  return {
    id,
    kind: "text",
    label,
    description,
    required,
    options: null,
    text: {
      multiline: false,
      minLength: numeric ? 0 : boundedInt(raw.minLength, 0, 0, MAX_TEXT),
      maxLength: numeric ? MAX_TEXT : boundedInt(raw.maxLength, MAX_TEXT, 1, MAX_TEXT),
      placeholder: null,
      secret: false,
      valueType: numeric ? "number" : "string",
      minimum: numeric ? number(raw.minimum) : null,
      maximum: numeric ? number(raw.maximum) : null,
    },
    allowOther: false,
    defaultValue:
      numeric
        ? number(raw.default)
        : typeof raw.default === "string"
          ? raw.default.slice(0, MAX_TEXT)
          : null,
  };
}

function projectMcp(request: PendingRequest, params: Record<string, unknown>, sessionId: string): UserInputRequest {
  const mode = text(params.mode, 64);
  if (mode === "url" || mode === "openai/userVerification") {
    return unsupported(
      request,
      sessionId,
      mode === "url"
        ? "External URLs are not opened from user-input requests."
        : "Device verification is not available in this request panel.",
    );
  }
  if (mode !== "form" && mode !== "openai/form" && mode !== "openaiForm") {
    return unsupported(request, sessionId, "Unsupported MCP elicitation mode.");
  }
  const schema = record(params.requestedSchema);
  const properties = schema ? record(schema.properties) : null;
  if (!schema || !properties || (schema.type !== undefined && schema.type !== "object")) {
    return unsupported(request, sessionId, "Unsupported MCP elicitation schema.");
  }
  const keys = Object.keys(properties);
  if (keys.length === 0 || keys.length > MAX_FIELDS) {
    return unsupported(request, sessionId, "Unsupported MCP elicitation field count.");
  }
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((entry): entry is string => typeof entry === "string")
      : [],
  );
  const fields: UserInputField[] = [];
  try {
    for (const key of keys) {
      if (!/^[A-Za-z0-9_.:-]{1,160}$/.test(key)) {
        throw new UserInputError("Invalid MCP field id", 409, "unsupported_schema");
      }
      const value = record(properties[key]);
      if (!value) throw new UserInputError("Malformed MCP field", 409, "unsupported_schema");
      fields.push(mcpField(key, value, required.has(key)));
    }
  } catch {
    return unsupported(request, sessionId, "Unsupported MCP elicitation schema.");
  }
  const first = fields[0]!;
  const base = baseRequest(request, sessionId);
  const message = text(params.message, MAX_SUMMARY) ?? "User input required";
  const serverName = text(params.serverName, MAX_LABEL);
  return {
    ...base,
    kind: fields.length > 1 ? "form" : first.kind,
    title: serverName ? `${serverName} · user input` : first.label,
    summary: message,
    fields,
    required: true,
    expiresAt: null,
    supported: true,
    unsupportedReason: null,
  };
}

export function projectUserInputRequest(
  request: PendingRequest,
  sessionId: string,
): UserInputRequest | null {
  const params = record(request.params);
  if (!params) return null;
  if (request.method === "item/tool/requestUserInput") {
    try {
      return projectCodex(request, params, sessionId);
    } catch (error) {
      if (!(error instanceof UserInputError)) throw error;
      return unsupported(request, sessionId, error.message);
    }
  }
  if (request.method === "mcpServer/elicitation/request") {
    return projectMcp(request, params, sessionId);
  }
  return null;
}

export function projectUserInputRequests(
  requests: readonly PendingRequest[],
  sessionId: string,
): UserInputRequest[] {
  return requests.flatMap((request) => {
    const projected = projectUserInputRequest(request, sessionId);
    return projected ? [projected] : [];
  });
}

function conflict(message: string): never {
  throw new UserInputError(message, 409, "validation_failed");
}

export function validateUserInputResponse(
  request: UserInputRequest,
  body: unknown,
  now = Date.now(),
): UserInputResponse {
  if (request.expiresAt !== null && now > request.expiresAt) {
    throw new UserInputError("This request is no longer pending", 404, "stale");
  }
  const input = record(body);
  if (!input) conflict("A user-input response is required");
  const decision = text(input.decision, 32);
  if (decision !== "submit" && decision !== "cancel") {
    conflict("decision must be submit or cancel");
  }
  if (decision === "cancel") {
    if (!request.supported && request.sourceMethod === "item/tool/requestUserInput") {
      throw new UserInputError(request.unsupportedReason ?? "Unsupported request", 409, "unsupported_schema");
    }
    return { requestId: request.requestId, decision: "cancel", answers: {} };
  }
  if (!request.supported) {
    throw new UserInputError(request.unsupportedReason ?? "Unsupported request", 409, "unsupported_schema");
  }
  const answersInput = record(input.answers);
  if (!answersInput) conflict("answers are required");
  const known = new Map(request.fields.map((field) => [field.id, field]));
  for (const key of Object.keys(answersInput)) {
    if (!known.has(key)) conflict(`Unknown answer field: ${key}`);
  }
  const answers: Record<string, UserInputFieldAnswer> = {};
  for (const field of request.fields) {
    const raw = record(answersInput[field.id]);
    if (!raw) {
      if (field.required) conflict(`Answer required for ${field.id}`);
      continue;
    }
    const selectedIds = Array.isArray(raw.selectedIds)
      ? raw.selectedIds
          .filter((entry): entry is string => typeof entry === "string")
          .map((entry) => entry.slice(0, MAX_LABEL))
      : [];
    if (new Set(selectedIds).size !== selectedIds.length) {
      conflict(`Duplicate selection for ${field.id}`);
    }
    const answerText = typeof raw.text === "string" ? raw.text : null;
    if (field.kind === "confirm") {
      if (typeof raw.confirmed !== "boolean") conflict(`Confirmation required for ${field.id}`);
      answers[field.id] = { confirmed: raw.confirmed };
      continue;
    }
    if (field.kind === "select") {
      if (selectedIds.length > 1) conflict(`Only one option may be selected for ${field.id}`);
      if (selectedIds.length === 1) {
        if (!field.options?.some((option) => option.id === selectedIds[0])) {
          conflict(`Unknown option for ${field.id}`);
        }
        answers[field.id] = { selectedIds };
        continue;
      }
      if (field.allowOther && answerText !== null && answerText.trim() !== "") {
        answers[field.id] = {
          text: answerText.slice(0, field.text?.maxLength ?? MAX_TEXT),
        };
        continue;
      }
      if (field.required) conflict(`An option is required for ${field.id}`);
      continue;
    }
    if (field.kind === "multiselect") {
      if (!field.required && selectedIds.length === 0) continue;
      if (field.required && selectedIds.length === 0) conflict(`At least one option is required for ${field.id}`);
      for (const selected of selectedIds) {
        if (!field.options?.some((option) => option.id === selected)) {
          conflict(`Unknown option for ${field.id}`);
        }
      }
      answers[field.id] = { selectedIds };
      continue;
    }
    if (answerText === null) conflict(`Text is required for ${field.id}`);
    const limits = field.text ?? {
      minLength: 0,
      maxLength: MAX_TEXT,
      valueType: "string",
      minimum: null,
      maximum: null,
    };
    if (answerText.length < limits.minLength || answerText.length > limits.maxLength) {
      conflict(`Text length is invalid for ${field.id}`);
    }
    if (limits.valueType === "number") {
      const parsed = Number(answerText);
      if (!Number.isFinite(parsed)) conflict(`A number is required for ${field.id}`);
      if (limits.minimum !== null && parsed < limits.minimum) conflict(`Value is below minimum for ${field.id}`);
      if (limits.maximum !== null && parsed > limits.maximum) conflict(`Value is above maximum for ${field.id}`);
    }
    answers[field.id] = { text: answerText };
  }
  return { requestId: request.requestId, decision: "submit", answers };
}

function codexAnswers(
  request: UserInputRequest,
  answers: Record<string, UserInputFieldAnswer>,
): Record<string, { answers: string[] }> {
  const result: Record<string, { answers: string[] }> = {};
  for (const field of request.fields) {
    const answer = answers[field.id];
    if (!answer) continue;
    if (field.kind === "confirm") {
      result[field.id] = { answers: [answer.confirmed === true ? "Yes" : "No"] };
    } else if (field.kind === "select") {
      const selected = answer.selectedIds?.[0];
      const option = field.options?.find((entry) => entry.id === selected);
      const text = answer.text?.trim();
      if (option || text) result[field.id] = { answers: [option?.label ?? text!] };
    } else if (field.kind === "multiselect") {
      result[field.id] = {
        answers: (answer.selectedIds ?? []).flatMap((selected) => {
          const option = field.options?.find((entry) => entry.id === selected);
          return option ? [option.label] : [];
        }),
      };
    } else if (field.kind === "text" && answer.text !== undefined) {
      result[field.id] = { answers: [answer.text] };
    }
  }
  return result;
}

function mcpContent(
  request: UserInputRequest,
  answers: Record<string, UserInputFieldAnswer>,
): Record<string, unknown> {
  const content: Record<string, unknown> = {};
  for (const field of request.fields) {
    const answer = answers[field.id];
    if (!answer) continue;
    if (field.kind === "confirm") {
      content[field.id] = answer.confirmed === true;
    } else if (field.kind === "select") {
      content[field.id] = answer.selectedIds?.[0] ?? answer.text ?? "";
    } else if (field.kind === "multiselect") {
      content[field.id] = answer.selectedIds ?? [];
    } else if (field.kind === "text") {
      content[field.id] =
        field.text?.valueType === "number" ? Number(answer.text) : answer.text ?? "";
    }
  }
  return content;
}

export function nativeUserInputResult(
  request: UserInputRequest,
  response: UserInputResponse,
): unknown {
  if (response.decision === "cancel") {
    if (request.sourceMethod === "item/tool/requestUserInput") {
      throw new UserInputError(
        "Codex user-input requests cannot be cancelled without an answer",
        409,
        "unsupported_cancel",
      );
    }
    return { action: "cancel", content: null, _meta: null };
  }
  if (request.sourceMethod === "item/tool/requestUserInput") {
    return { answers: codexAnswers(request, response.answers) };
  }
  return {
    action: "accept",
    content: mcpContent(request, response.answers),
    _meta: null,
  };
}
