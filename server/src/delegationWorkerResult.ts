export const WORKER_RESULT_VERSION = "worker-result-v1" as const;

export type WorkerResultStatus =
  | "succeeded"
  | "failed"
  | "canceled"
  | "outcome_unknown";

export interface WorkerResultDocument {
  version: typeof WORKER_RESULT_VERSION;
  status: WorkerResultStatus;
  changedFiles: string[];
  commands: string[];
  tests: string[];
  failureReason: string | null;
  tokensUsed: number | null;
  summary: string | null;
}

const WORKER_RESULT_STATUSES: readonly WorkerResultStatus[] = [
  "succeeded",
  "failed",
  "canceled",
  "outcome_unknown",
];
const MAX_SUMMARY_LINES = 30;
const MAX_SUMMARY_BYTES = 4096;
const MAX_LIST_ITEMS = 200;
const MAX_LIST_ITEM_CHARACTERS = 512;
const MAX_FAILURE_REASON_CHARACTERS = 2000;
const TRUNCATION_MARKER = "\n[truncated]";

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROL_CHARACTERS_GLOBAL = /[\u0000-\u001f\u007f-\u009f]/g;
const SUMMARY_CONTROL_CHARACTERS_GLOBAL =
  /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;

function isWorkerResultStatus(value: string): value is WorkerResultStatus {
  return WORKER_RESULT_STATUSES.includes(value as WorkerResultStatus);
}

function truncateCharacters(value: string, maximum: number): string {
  let result = "";
  let count = 0;
  for (const character of value) {
    if (count >= maximum) break;
    result += character;
    count += 1;
  }
  return result;
}

function hasAtMostCharacters(value: string, maximum: number): boolean {
  let count = 0;
  for (const _character of value) {
    count += 1;
    if (count > maximum) return false;
  }
  return true;
}

function normalizeList(values: string[]): string[] {
  if (!Array.isArray(values) || values.some((value) => typeof value !== "string")) {
    throw new TypeError("worker result lists must contain only strings");
  }
  return values
    .slice(0, MAX_LIST_ITEMS)
    .map((value) =>
      truncateCharacters(
        value.replace(CONTROL_CHARACTERS_GLOBAL, ""),
        MAX_LIST_ITEM_CHARACTERS,
      ),
    );
}

function normalizeFailureReason(value: string | null): string | null {
  if (value === null) return null;
  if (typeof value !== "string") {
    throw new TypeError("worker result failureReason must be a string or null");
  }
  return truncateCharacters(
    value.replace(CONTROL_CHARACTERS_GLOBAL, ""),
    MAX_FAILURE_REASON_CHARACTERS,
  );
}

function normalizeSummary(value: string | null): string {
  if (value === null) return "";
  if (typeof value !== "string") {
    throw new TypeError("worker result summary must be a string or null");
  }
  return value
    .replace(/\r\n?/g, "\n")
    .replace(SUMMARY_CONTROL_CHARACTERS_GLOBAL, "");
}

function summaryLineCount(value: string): number {
  return value === "" ? 0 : value.split("\n").length;
}

function summaryWithinBounds(value: string): boolean {
  return (
    Buffer.byteLength(value, "utf8") <= MAX_SUMMARY_BYTES &&
    summaryLineCount(value) <= MAX_SUMMARY_LINES
  );
}

function truncateUtf8(value: string, maximumBytes: number): string {
  let result = "";
  let bytes = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (bytes + characterBytes > maximumBytes) break;
    result += character;
    bytes += characterBytes;
  }
  return result;
}

function boundSummary(value: string | null): string {
  const normalized = normalizeSummary(value);
  if (summaryWithinBounds(normalized)) return normalized;

  const contentLineLimit = MAX_SUMMARY_LINES - 1;
  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, "utf8");
  const bounded = normalized
    .split("\n")
    .slice(0, contentLineLimit)
    .join("\n")
    .replace(/\n+$/, "");
  return `${truncateUtf8(bounded, MAX_SUMMARY_BYTES - markerBytes)}${TRUNCATION_MARKER}`;
}

function normalizeTokensUsed(value: number | null): number | null {
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("worker result tokensUsed must be a non-negative integer or null");
  }
  return value;
}

/**
 * Render the versioned worker evidence document.
 *
 * Raw `codex exec -o` output is parsed only as summary text. It is normalized
 * into this schema, while status, changed files, commands, tests, failure
 * reason, and token usage come from bounded worker metadata.
 */
export function renderWorkerResult(doc: WorkerResultDocument): string {
  if (doc.version !== WORKER_RESULT_VERSION) {
    throw new RangeError(`unsupported worker result version: ${String(doc.version)}`);
  }
  if (!isWorkerResultStatus(doc.status)) {
    throw new RangeError(`unknown worker result status: ${String(doc.status)}`);
  }

  const changedFiles = normalizeList(doc.changedFiles);
  const commands = normalizeList(doc.commands);
  const tests = normalizeList(doc.tests);
  const failureReason = normalizeFailureReason(doc.failureReason);
  const tokensUsed = normalizeTokensUsed(doc.tokensUsed);
  const summary = boundSummary(doc.summary);

  const header = [
    WORKER_RESULT_VERSION,
    `status: ${doc.status}`,
    `changed_files: ${JSON.stringify(changedFiles)}`,
    `commands: ${JSON.stringify(commands)}`,
    `tests: ${JSON.stringify(tests)}`,
    `failure_reason: ${JSON.stringify(failureReason)}`,
    `tokens_used: ${tokensUsed === null ? "null" : String(tokensUsed)}`,
  ].join("\n");
  return `${header}\nsummary:${summary ? `\n${summary}` : ""}`;
}

function readField(line: string | undefined, name: string): string | null {
  const prefix = `${name}: `;
  return line !== undefined && line.startsWith(prefix) ? line.slice(prefix.length) : null;
}

function parseStringArray(value: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length > MAX_LIST_ITEMS) return null;

  const result: string[] = [];
  for (const item of parsed) {
    if (
      typeof item !== "string" ||
      CONTROL_CHARACTERS.test(item) ||
      !hasAtMostCharacters(item, MAX_LIST_ITEM_CHARACTERS)
    ) {
      return null;
    }
    result.push(item);
  }
  return result;
}

function parseFailureReason(value: string): string | null | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (parsed === null) return null;
  if (
    typeof parsed !== "string" ||
    CONTROL_CHARACTERS.test(parsed) ||
    !hasAtMostCharacters(parsed, MAX_FAILURE_REASON_CHARACTERS)
  ) {
    return undefined;
  }
  return parsed;
}

/**
 * Parse only the canonical worker-result-v1 text shape. Unknown versions,
 * statuses, field order, JSON types, or out-of-bound values are rejected.
 */
export function parseWorkerResult(text: string): WorkerResultDocument | null {
  if (typeof text !== "string" || text === "" || CONTROL_CHARACTERS.test(text.replace(/\n/g, ""))) {
    return null;
  }

  const lines = text.split("\n");
  if (lines.length < 8 || lines[0] !== WORKER_RESULT_VERSION || lines[7] !== "summary:") {
    return null;
  }

  const statusText = readField(lines[1], "status");
  if (statusText === null || !isWorkerResultStatus(statusText)) return null;

  const changedFiles = parseStringArray(readField(lines[2], "changed_files") ?? "");
  const commands = parseStringArray(readField(lines[3], "commands") ?? "");
  const tests = parseStringArray(readField(lines[4], "tests") ?? "");
  if (!changedFiles || !commands || !tests) return null;

  const failureReasonText = readField(lines[5], "failure_reason");
  if (failureReasonText === null) return null;
  const failureReason = parseFailureReason(failureReasonText);
  if (failureReason === undefined) return null;

  const tokensText = readField(lines[6], "tokens_used");
  if (tokensText === null) return null;
  let tokensUsed: number | null;
  if (tokensText === "null") {
    tokensUsed = null;
  } else if (/^(?:0|[1-9]\d*)$/.test(tokensText)) {
    tokensUsed = Number(tokensText);
    if (!Number.isSafeInteger(tokensUsed)) return null;
  } else {
    return null;
  }

  const summaryText = lines.slice(8).join("\n");
  if (!summaryWithinBounds(summaryText)) return null;

  return {
    version: WORKER_RESULT_VERSION,
    status: statusText,
    changedFiles,
    commands,
    tests,
    failureReason,
    tokensUsed,
    summary: summaryText === "" ? null : summaryText,
  };
}
