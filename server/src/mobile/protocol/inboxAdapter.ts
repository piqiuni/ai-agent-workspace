import type { JsonObject, JsonValue } from "@sovrel/mobile-contracts";
import type { MobileInboxAuthority } from "../inbox/types.js";
import { MobileInboxAuthorityError } from "../inbox/types.js";
import type { MobileProtocolRegistry } from "./capabilities.js";
import { MobileProtocolError, protocolErrorFor } from "./errors.js";
import type { MobileOperationHandlerResult } from "./types.js";

const ITEM_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,239}$/;
const OPTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const FIELD_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,160}$/;
const MAX_FORM_VALUE_BYTES = 48 * 1024;
const MAX_FORM_KEYS = 32;
const MAX_TEXT_VALUE = 20_000;
const MAX_MULTI_VALUES = 100;
const MAX_OPTION_VALUE = 160;

export function registerMobileInboxProtocol(
  registry: MobileProtocolRegistry,
  authority: MobileInboxAuthority,
): void {
  registry
    .declareCapability({ id: "core.inbox", revision: 1, support: "supported" })
    .registerMethod({
      capabilityId: "core.inbox",
      name: "inbox.snapshot",
      revision: 1,
      safety: "read",
      requiredGrant: "approvals.read",
      timeoutMs: 15_000,
      validateParams: validateSnapshotParams,
      handler: async (_params, context) => {
        context.signal.throwIfAborted();
        const snapshot = await authority.readSnapshot(context.auth, context.signal);
        context.signal.throwIfAborted();
        return snapshot as unknown as JsonValue;
      },
    })
    .registerMethod({
      capabilityId: "core.inbox",
      name: "inbox.decide",
      revision: 1,
      safety: "operation",
      requiredGrant: "approvals.decide",
      validateParams: validateDecisionParams,
      handler: async (params, context) =>
        executeMutation(
          authority.decide(
            {
              itemId: String(params.itemId),
              expectedRevision: Number(params.expectedRevision),
              decision: params.decision as "approve" | "deny" | "select",
              ...(typeof params.optionId === "string" ? { optionId: params.optionId } : {}),
            },
            context.auth,
            context.signal,
          ),
          String(params.itemId),
        ),
    })
    .registerMethod({
      capabilityId: "core.inbox",
      name: "inbox.respond",
      revision: 1,
      safety: "operation",
      requiredGrant: "user_input.respond",
      validateParams: validateResponseParams,
      handler: async (params, context) =>
        executeMutation(
          authority.respond(
            {
              itemId: String(params.itemId),
              expectedRevision: Number(params.expectedRevision),
              values: params.values as Record<string, unknown>,
            },
            context.auth,
            context.signal,
          ),
          String(params.itemId),
        ),
    });
}

async function executeMutation(
  mutation: Promise<{ readonly kind: "accepted" | "outcome_unknown"; readonly itemId: string }>,
  itemId: string,
): Promise<MobileOperationHandlerResult> {
  try {
    const result = await mutation;
    if (result.kind === "accepted") {
      return {
        state: "completed",
        resultRef: { kind: "inbox-item", id: result.itemId || itemId },
      };
    }
    return {
      state: "outcome_unknown",
      error: protocolErrorFor("operation_outcome_unknown", {
        safeToRetrySameOperation: false,
      }),
    };
  } catch (error) {
    if (error instanceof MobileInboxAuthorityError) {
      throw mapAuthorityError(error);
    }
    throw error;
  }
}

function mapAuthorityError(error: MobileInboxAuthorityError): MobileProtocolError {
  switch (error.code) {
    case "not_found":
      return new MobileProtocolError({
        code: "not_found",
        messageKey: "mobile.error.inbox_item_missing",
        safeToRetrySameOperation: true,
      });
    case "forbidden":
      return new MobileProtocolError({
        code: "forbidden",
        messageKey: "mobile.error.inbox_forbidden",
        safeToRetrySameOperation: true,
      });
    case "invalid_params":
      return new MobileProtocolError({
        code: "invalid_params",
        messageKey: "mobile.error.inbox_invalid_response",
        safeToRetrySameOperation: true,
      });
    case "unsupported":
      return new MobileProtocolError({
        code: "conflict",
        messageKey: "mobile.error.inbox_unsupported",
        safeToRetrySameOperation: true,
      });
    case "host_offline":
      return new MobileProtocolError({
        code: "conflict",
        messageKey: "mobile.error.inbox_host_offline",
        safeToRetrySameOperation: true,
      });
    case "conflict":
      return new MobileProtocolError({
        code: "conflict",
        messageKey: "mobile.error.inbox_conflict",
        safeToRetrySameOperation: true,
      });
  }
}

function validateSnapshotParams(params: JsonObject): void {
  if (Object.keys(params).length !== 0) {
    throw invalid("mobile.error.inbox_unexpected_params");
  }
}

function validateDecisionParams(params: JsonObject): void {
  rejectUnknownKeys(params, ["itemId", "expectedRevision", "decision", "optionId"]);
  validateItemAndRevision(params);
  if (
    params.decision !== "approve" &&
    params.decision !== "deny" &&
    params.decision !== "select"
  ) {
    throw invalid("mobile.error.inbox_invalid_decision");
  }
  if (params.decision === "select") {
    if (
      typeof params.optionId !== "string" ||
      !OPTION_ID_PATTERN.test(params.optionId)
    ) {
      throw invalid("mobile.error.inbox_invalid_option");
    }
  } else if (params.optionId !== undefined) {
    throw invalid("mobile.error.inbox_unexpected_params");
  }
}

function validateResponseParams(params: JsonObject): void {
  rejectUnknownKeys(params, ["itemId", "expectedRevision", "values"]);
  validateItemAndRevision(params);
  const values = params.values;
  if (!isRecord(values)) throw invalid("mobile.error.inbox_invalid_response");
  const keys = Object.keys(values);
  if (keys.length > MAX_FORM_KEYS) throw invalid("mobile.error.inbox_invalid_response");
  for (const key of keys) {
    if (!FIELD_ID_PATTERN.test(key)) {
      throw invalid("mobile.error.inbox_invalid_response");
    }
    const value = values[key];
    if (typeof value === "boolean") continue;
    if (typeof value === "string") {
      if (value.length > MAX_TEXT_VALUE) {
        throw invalid("mobile.error.inbox_invalid_response");
      }
      continue;
    }
    if (
      Array.isArray(value) &&
      value.length <= MAX_MULTI_VALUES &&
      value.every(
        (entry) =>
          typeof entry === "string" &&
          entry.length > 0 &&
          entry.length <= MAX_OPTION_VALUE,
      )
    ) {
      continue;
    }
    throw invalid("mobile.error.inbox_invalid_response");
  }
  if (Buffer.byteLength(JSON.stringify(values), "utf8") > MAX_FORM_VALUE_BYTES) {
    throw invalid("mobile.error.inbox_response_too_large");
  }
}

function validateItemAndRevision(params: JsonObject): void {
  if (
    typeof params.itemId !== "string" ||
    !ITEM_ID_PATTERN.test(params.itemId) ||
    typeof params.expectedRevision !== "number" ||
    !Number.isSafeInteger(params.expectedRevision) ||
    params.expectedRevision < 1
  ) {
    throw invalid("mobile.error.inbox_invalid_item");
  }
}

function rejectUnknownKeys(params: JsonObject, allowed: readonly string[]): void {
  const accepted = new Set(allowed);
  if (Object.keys(params).some((key) => !accepted.has(key))) {
    throw invalid("mobile.error.inbox_unexpected_params");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(messageKey: string): MobileProtocolError {
  return new MobileProtocolError({
    code: "invalid_params",
    messageKey,
    safeToRetrySameOperation: true,
  });
}
