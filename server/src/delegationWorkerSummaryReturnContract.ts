export const SUMMARY_RETURN_VERSION = 1;
export const SUMMARY_RETURN_STATES = [
  "prepared",
  "sending",
  "accepted",
  "outcome_unknown",
  "blocked",
] as const;
export type SummaryReturnState = (typeof SUMMARY_RETURN_STATES)[number];
export type SummaryReturnAckMode = "start" | "queue";

export interface CodexWorkerSummaryReturn {
  version: 1;
  executionId: string;
  delegationId: string;
  sourceHostId: string;
  sourceSessionId: string;
  summaryDigest: string;
  clientMessageId: string;
  state: SummaryReturnState;
  preparedAt: number;
  sendingAt: number | null;
  acceptedAt: number | null;
  outcomeUnknownAt: number | null;
  blockedAt: number | null;
  ackMode: SummaryReturnAckMode | null;
  turnId: string | null;
  errorCode: string | null;
  error: string | null;
  updatedAt: number;
}

const EXECUTION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ERROR_CODE = /^[a-z0-9_]+$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

function boundedIdentity(value: unknown, maximum: number): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum) {
    return null;
  }
  return /[\u0000-\u001f\u007f]/.test(value) ? null : value;
}

function optionalTimestamp(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    return undefined;
  }
  return value;
}

export function parseSummaryReturn(value: unknown): CodexWorkerSummaryReturn | null {
  if (value === null || value === undefined) return null;
  try {
    const parsed = JSON.parse(String(value)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    if (record.version !== SUMMARY_RETURN_VERSION) return null;
    const executionId = boundedIdentity(record.executionId, 128);
    const delegationId = boundedIdentity(record.delegationId, 128);
    const sourceHostId = boundedIdentity(record.sourceHostId, 128);
    const sourceSessionId = boundedIdentity(record.sourceSessionId, 512);
    const clientMessageId = boundedIdentity(record.clientMessageId, 128);
    const summaryDigest =
      typeof record.summaryDigest === "string" && DIGEST.test(record.summaryDigest)
        ? record.summaryDigest
        : null;
    if (
      !executionId ||
      !EXECUTION_ID.test(executionId) ||
      !delegationId ||
      !sourceHostId ||
      !sourceSessionId ||
      !clientMessageId ||
      !EXECUTION_ID.test(clientMessageId) ||
      !summaryDigest ||
      typeof record.state !== "string" ||
      !(SUMMARY_RETURN_STATES as readonly string[]).includes(record.state)
    ) {
      return null;
    }
    const preparedAt = optionalTimestamp(record.preparedAt);
    const sendingAt = optionalTimestamp(record.sendingAt);
    const acceptedAt = optionalTimestamp(record.acceptedAt);
    const outcomeUnknownAt = optionalTimestamp(record.outcomeUnknownAt);
    const blockedAt = optionalTimestamp(record.blockedAt);
    const updatedAt = optionalTimestamp(record.updatedAt);
    if (
      preparedAt === undefined ||
      preparedAt === null ||
      sendingAt === undefined ||
      acceptedAt === undefined ||
      outcomeUnknownAt === undefined ||
      blockedAt === undefined ||
      updatedAt === undefined ||
      updatedAt === null
    ) {
      return null;
    }
    if (
      record.ackMode !== null &&
      record.ackMode !== "start" &&
      record.ackMode !== "queue"
    ) {
      return null;
    }
    const turnId =
      record.turnId === null ? null : boundedIdentity(record.turnId, 512);
    if (record.turnId !== null && !turnId) return null;
    const errorCode =
      record.errorCode === null ? null : String(record.errorCode);
    if (
      errorCode !== null &&
      (errorCode.length > 80 || !ERROR_CODE.test(errorCode))
    ) {
      return null;
    }
    const error = record.error === null ? null : String(record.error);
    if (error !== null && Buffer.byteLength(error, "utf8") > 1_024) {
      return null;
    }
    return {
      version: SUMMARY_RETURN_VERSION,
      executionId,
      delegationId,
      sourceHostId,
      sourceSessionId,
      summaryDigest,
      clientMessageId,
      state: record.state as SummaryReturnState,
      preparedAt,
      sendingAt,
      acceptedAt,
      outcomeUnknownAt,
      blockedAt,
      ackMode:
        record.ackMode === "start" || record.ackMode === "queue"
          ? record.ackMode
          : null,
      turnId,
      errorCode,
      error,
      updatedAt,
    };
  } catch {
    return null;
  }
}

export function summaryReturnJson(receipt: CodexWorkerSummaryReturn): string {
  return JSON.stringify(receipt);
}
