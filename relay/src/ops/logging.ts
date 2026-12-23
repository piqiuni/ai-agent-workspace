import type { ControlHttpLogger } from "../control/controlHttpServer.js";

export type PublicRelayLogLevel = "error" | "info" | "warn";
export type PublicRelayLogValue = string | number | boolean;
export type PublicRelayLogFields = Readonly<Record<string, PublicRelayLogValue>>;

export interface PublicRelayLogRecord {
  readonly timestamp: number;
  readonly level: PublicRelayLogLevel;
  readonly event: string;
  readonly fields: PublicRelayLogFields;
}

export type PublicRelayLogSink = (record: PublicRelayLogRecord) => void;

export interface PublicRelayLoggerOptions {
  readonly level?: PublicRelayLogLevel;
  readonly now?: () => number;
  readonly sink?: PublicRelayLogSink;
}

const LEVEL_RANK: Readonly<Record<PublicRelayLogLevel, number>> = Object.freeze({
  error: 0,
  warn: 1,
  info: 2,
});

const SAFE_FIELDS: ReadonlySet<string> = new Set([
  "accessMetadataEntries",
  "accounts",
  "active",
  "activeRoutes",
  "allowed",
  "auditEntries",
  "backupsCreated",
  "channel",
  "code",
  "configured",
  "controlPort",
  "count",
  "credentials",
  "denied",
  "devices",
  "durationMs",
  "failures",
  "forced",
  "forwardedBytes",
  "forwardedFrames",
  "healthy",
  "httpStatus",
  "intervalMs",
  "mode",
  "operation",
  "outcome",
  "pairedRoutes",
  "persistenceFailures",
  "phase",
  "port",
  "p2pSignalingBytes",
  "p2pSignalingFrames",
  "p2pSignalingRejected",
  "pruned",
  "pushCredentials",
  "rateLimited",
  "ready",
  "reason",
  "rejectedJoins",
  "replaced",
  "retentionFailures",
  "role",
  "routes",
  "schemaVersion",
  "secure",
  "started",
  "status",
  "total",
  "unauthorized",
  "version",
]);

const SAFE_EVENT = /^[a-z][a-z0-9_]{1,63}$/;
const SAFE_WORD = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const SAFE_CODE = /^[a-z][a-z0-9_]{1,63}$/;
const UNSAFE_CODE = /secret|token|password|passphrase|bearer|private|credential/i;
const UNSAFE_VALUE =
  /(?:bearer|do_not|frame|opaque|passphrase|password|payload|pem|private|rjc_|rkt_|secret|sentinel)/i;
const MAX_FIELDS = 24;

function defaultSink(record: PublicRelayLogRecord): void {
  const line = `${JSON.stringify(record)}\n`;
  if (record.level === "info") process.stdout.write(line);
  else process.stderr.write(line);
}

function safeString(value: string): string {
  if (
    SAFE_WORD.test(value) &&
    !UNSAFE_VALUE.test(value) &&
    !/^[0-9a-f]{32,}$/i.test(value)
  ) {
    return value;
  }
  return "[redacted]";
}

export function redactPublicLogFields(fields: unknown): PublicRelayLogFields {
  if (typeof fields !== "object" || fields === null || Array.isArray(fields)) {
    return Object.freeze({});
  }
  const output: Record<string, PublicRelayLogValue> = {};
  const keys = Object.keys(fields)
    .filter((key) => SAFE_FIELDS.has(key))
    .sort()
    .slice(0, MAX_FIELDS);
  for (const key of keys) {
    const value = (fields as Record<string, unknown>)[key];
    if (typeof value === "boolean") {
      output[key] = value;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      output[key] = value;
    } else if (typeof value === "string") {
      output[key] =
        key === "code" && SAFE_CODE.test(value) && !UNSAFE_CODE.test(value)
          ? value
          : safeString(value);
    }
  }
  return Object.freeze(output);
}

export class PublicRelayLogger implements ControlHttpLogger {
  readonly #level: PublicRelayLogLevel;
  readonly #now: () => number;
  readonly #sink: PublicRelayLogSink;

  constructor(options: PublicRelayLoggerOptions = {}) {
    this.#level = options.level ?? "info";
    this.#now = options.now ?? Date.now;
    this.#sink = options.sink ?? defaultSink;
  }

  emit(
    level: PublicRelayLogLevel,
    event: string,
    fields: Readonly<Record<string, unknown>> = {},
  ): PublicRelayLogRecord | null {
    if (LEVEL_RANK[level] > LEVEL_RANK[this.#level]) return null;
    const safeEvent =
      typeof event === "string" && SAFE_EVENT.test(event) && !UNSAFE_VALUE.test(event)
        ? event
        : "invalid_event";
    const record: PublicRelayLogRecord = Object.freeze({
      timestamp: this.#now(),
      level,
      event: safeEvent,
      fields: redactPublicLogFields(fields),
    });
    try {
      this.#sink(record);
    } catch {
      /* logging must never break request handling */
    }
    return record;
  }

  info(event: string, fields: Readonly<Record<string, unknown>> = {}): PublicRelayLogRecord | null {
    return this.emit("info", event, fields);
  }

  warn(
    event: string,
    fields: Readonly<Record<string, PublicRelayLogValue>> = {},
  ): PublicRelayLogRecord | null {
    return this.emit("warn", event, fields);
  }

  error(
    event: string,
    fields: Readonly<Record<string, unknown>> = {},
  ): PublicRelayLogRecord | null {
    return this.emit("error", event, fields);
  }

  securityEvent(
    level: PublicRelayLogLevel,
    event: string,
    fields: Readonly<Record<string, unknown>> = {},
  ): PublicRelayLogRecord | null {
    return this.emit(level, event, fields);
  }
}
