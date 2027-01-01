import path from "node:path";

import {
  codexVersionFromUserAgent,
  parseCodexVersion,
} from "./codexTerminalPrereq.js";
import { redactSensitiveText } from "./sessions/redaction.js";

export const CODEX_APP_SERVER_COMPATIBILITY_CONTRACT =
  "codex-app-server.initialize.v1" as const;

export const CODEX_APP_SERVER_VERIFIED_VERSIONS = Object.freeze([
  "0.172.0",
  "0.180.0",
] as const);

const VERIFIED_VERSION_SET = new Set<string>(CODEX_APP_SERVER_VERIFIED_VERSIONS);
const BARE_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;
const SAFE_PLATFORM_LABEL = /^[a-z][a-z0-9._-]{0,31}$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const DEFAULT_INIT_TIMEOUT_MS = 25_000;
const MAX_INIT_TIMEOUT_MS = 120_000;

export function boundedCodexAppServerInitTimeoutMs(value: number | undefined): number {
  if (!Number.isFinite(value)) return DEFAULT_INIT_TIMEOUT_MS;
  return Math.min(MAX_INIT_TIMEOUT_MS, Math.max(50, Math.trunc(value!)));
}

export type CodexAppServerCompatibilityStatus =
  | "checking"
  | "compatible"
  | "incompatible";

export type CodexAppServerCompatibilityErrorCode =
  | "initialize_timeout"
  | "initialize_rejected"
  | "initialize_failed"
  | "initialize_response_invalid"
  | "provider_mismatch"
  | "version_unrecognized"
  | "capability_matrix_required";

export type CodexAppServerVersionSource =
  | "initialize"
  | "previous_initialize"
  | "cached_cli_probe";

export interface CodexAppServerCompatibilityReport {
  contract: typeof CODEX_APP_SERVER_COMPATIBILITY_CONTRACT;
  status: CodexAppServerCompatibilityStatus;
  version: string | null;
  versionSource: CodexAppServerVersionSource | null;
  support: "verified_matrix" | "contract_only" | null;
  platformFamily: string | null;
  platformOs: string | null;
  declaredCapabilities: string[];
  transportConnected: boolean;
  checkedAt: number | null;
  errorCode: CodexAppServerCompatibilityErrorCode | null;
  message: string | null;
  nextAction: string | null;
}

export interface CodexAppServerInitializeResult {
  userAgent: string;
  codexHome: string;
  platformFamily?: string;
  platformOs?: string;
}

export type CodexAppServerInitializeAssessment =
  | {
      ok: true;
      report: CodexAppServerCompatibilityReport;
      result: CodexAppServerInitializeResult;
    }
  | {
      ok: false;
      report: CodexAppServerCompatibilityReport;
    };

interface CompatibilityTiming {
  now: number;
  versionHint?: string | null;
  versionSource?: CodexAppServerVersionSource | null;
}

function normalizedVersionHint(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (BARE_VERSION.test(trimmed)) return trimmed;
  return parseCodexVersion(trimmed);
}

function cleanCapabilityNames(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => /^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(value)))].sort();
}

function reportBase(
  status: CodexAppServerCompatibilityStatus,
  declaredCapabilities: readonly string[],
): CodexAppServerCompatibilityReport {
  return {
    contract: CODEX_APP_SERVER_COMPATIBILITY_CONTRACT,
    status,
    version: null,
    versionSource: null,
    support: null,
    platformFamily: null,
    platformOs: null,
    declaredCapabilities: cleanCapabilityNames(declaredCapabilities),
    transportConnected: status !== "checking",
    checkedAt: status === "checking" ? null : 0,
    errorCode: null,
    message: null,
    nextAction: null,
  };
}

export function startCodexAppServerCompatibility(
  declaredCapabilities: readonly string[],
  timing: CompatibilityTiming,
): CodexAppServerCompatibilityReport {
  return {
    ...reportBase("checking", declaredCapabilities),
    version: normalizedVersionHint(timing.versionHint),
    versionSource: timing.versionSource ?? null,
    transportConnected: false,
  };
}

function isAbsolutePathOnEitherPlatform(value: string): boolean {
  return path.win32.isAbsolute(value) || path.posix.isAbsolute(value);
}

function boundedSafeString(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > limit || CONTROL_CHARACTERS.test(trimmed)) return null;
  return trimmed;
}

function incompatibleReport(
  declaredCapabilities: readonly string[],
  timing: CompatibilityTiming,
  errorCode: CodexAppServerCompatibilityErrorCode,
  message: string,
  nextAction: string,
): CodexAppServerCompatibilityReport {
  return {
    ...reportBase("incompatible", declaredCapabilities),
    version: normalizedVersionHint(timing.versionHint),
    versionSource: timing.versionSource ?? null,
    transportConnected: true,
    checkedAt: timing.now,
    errorCode,
    message,
    nextAction,
  };
}

function responseInvalid(
  declaredCapabilities: readonly string[],
  timing: CompatibilityTiming,
  detail: string,
): CodexAppServerInitializeAssessment {
  return {
    ok: false,
    report: incompatibleReport(
      declaredCapabilities,
      timing,
      "initialize_response_invalid",
      `The app-server initialize response ${detail}.`,
      "Install a verified Codex CLI or update Sovrel to a version that supports this app-server response, then reconnect.",
    ),
  };
}

export function assessCodexAppServerInitializeResult(
  raw: unknown,
  declaredCapabilities: readonly string[],
  timing: CompatibilityTiming,
): CodexAppServerInitializeAssessment {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return responseInvalid(declaredCapabilities, timing, "is not an object");
  }
  const value = raw as Record<string, unknown>;
  const userAgent = boundedSafeString(value.userAgent, 512);
  if (!userAgent) {
    return responseInvalid(declaredCapabilities, timing, "is missing a bounded userAgent");
  }
  const codexHome = boundedSafeString(value.codexHome, 4096);
  if (!codexHome || !isAbsolutePathOnEitherPlatform(codexHome)) {
    return responseInvalid(
      declaredCapabilities,
      timing,
      "is missing an absolute codexHome",
    );
  }

  const platformFamily =
    value.platformFamily === undefined
      ? undefined
      : boundedSafeString(value.platformFamily, 32)?.toLowerCase();
  if (
    value.platformFamily !== undefined &&
    (!platformFamily || !SAFE_PLATFORM_LABEL.test(platformFamily))
  ) {
    return responseInvalid(declaredCapabilities, timing, "has an invalid platformFamily");
  }
  const platformOs =
    value.platformOs === undefined
      ? undefined
      : boundedSafeString(value.platformOs, 32)?.toLowerCase();
  if (
    value.platformOs !== undefined
    && (!platformOs || !SAFE_PLATFORM_LABEL.test(platformOs))
  ) {
    return responseInvalid(declaredCapabilities, timing, "has an invalid platformOs");
  }

  const version = codexVersionFromUserAgent(userAgent);
  if (!version) {
    const errorCode: CodexAppServerCompatibilityErrorCode =
      /^codex/i.test(userAgent) ? "version_unrecognized" : "provider_mismatch";
    const message =
      errorCode === "provider_mismatch"
        ? "The initialized provider did not identify itself as Codex."
        : "The Codex app-server did not return one unambiguous provider version.";
    return {
      ok: false,
      report: incompatibleReport(
        declaredCapabilities,
        timing,
        errorCode,
        message,
        errorCode === "provider_mismatch"
          ? "Point the Host's codexBin setting at a Codex CLI installation, then reconnect."
          : "Install a verified Codex CLI or update Sovrel to recognize this app-server user agent, then reconnect.",
      ),
    };
  }

  if (!VERIFIED_VERSION_SET.has(version)) {
    return {
      ok: false,
      report: {
        ...reportBase("incompatible", declaredCapabilities),
        version,
        versionSource: "initialize",
        support: "contract_only",
        platformFamily: platformFamily ?? null,
        platformOs: platformOs ?? null,
        transportConnected: true,
        checkedAt: timing.now,
        errorCode: "capability_matrix_required",
        message:
          "The Codex app-server completed initialize, but this provider version is not in Sovrel's verified capability matrix.",
        nextAction:
          "Install a verified Codex CLI or update Sovrel with tested app-server capabilities for this version, then reconnect.",
      },
    };
  }

  return {
    ok: true,
    result: {
      userAgent,
      codexHome,
      ...(platformFamily ? { platformFamily } : {}),
      ...(platformOs ? { platformOs } : {}),
    },
    report: {
      ...reportBase("compatible", declaredCapabilities),
      version,
      versionSource: "initialize",
      support: "verified_matrix",
      platformFamily: platformFamily ?? null,
      platformOs: platformOs ?? null,
      transportConnected: true,
      checkedAt: timing.now,
      nextAction: null,
    },
  };
}

function failureCodeFor(error: unknown): CodexAppServerCompatibilityErrorCode {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/timed? ?out|timeout/i.test(message)) return "initialize_timeout";
  if (/^initialize\b/i.test(message) || /initialized/i.test(message)) {
    return "initialize_rejected";
  }
  return "initialize_failed";
}

function failureAction(code: CodexAppServerCompatibilityErrorCode): string {
  switch (code) {
    case "initialize_timeout":
      return "Verify the Host's Codex CLI version and app-server startup, then update Codex or Sovrel and reconnect.";
    case "initialize_rejected":
      return "Inspect the redacted provider diagnostic, install a verified Codex CLI or update Sovrel, then reconnect.";
    default:
      return "Check that the Host starts a supported Codex app-server and that it stays connected through initialization, then retry.";
  }
}

export function codexAppServerCompatibilityFailure(
  error: unknown,
  declaredCapabilities: readonly string[],
  timing: CompatibilityTiming,
): CodexAppServerCompatibilityReport {
  const code = failureCodeFor(error);
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const safe = redactSensitiveText(raw, 320) || "The provider handshake failed without a diagnostic.";
  const message =
    code === "initialize_timeout"
      ? `The Codex app-server did not complete initialize before the deadline (${safe}).`
      : `The Codex app-server failed during initialization (${safe}).`;
  return incompatibleReport(
    declaredCapabilities,
    timing,
    code,
    message,
    failureAction(code),
  );
}

export function formatCodexAppServerCompatibilityFailure(
  report: CodexAppServerCompatibilityReport,
): string {
  const version = report.version
    ? `Observed version ${report.version}.`
    : "Observed version is unavailable.";
  return [
    `Codex app-server compatibility failed [${report.errorCode ?? "incompatible"}].`,
    report.message,
    version,
    report.nextAction,
  ]
    .filter(Boolean)
    .join(" ");
}

export class CodexAppServerCompatibilityError extends Error {
  readonly hostErrorKind = "protocol-error" as const;
  readonly compatibility: CodexAppServerCompatibilityReport;
  readonly code: CodexAppServerCompatibilityErrorCode;

  constructor(report: CodexAppServerCompatibilityReport) {
    super(formatCodexAppServerCompatibilityFailure(report));
    this.name = "CodexAppServerCompatibilityError";
    this.compatibility = report;
    this.code = report.errorCode ?? "initialize_failed";
  }
}

export interface CodexAppServerInitializationTransport {
  request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<T>;
  notify(method: string, params?: unknown): void;
  readonly closed: boolean;
}

export interface CodexAppServerInitializationOutcome {
  report: CodexAppServerCompatibilityReport;
  result: CodexAppServerInitializeResult;
}

/**
 * Complete initialize strictly in protocol order. A response is assessed before
 * the initialized notification is sent, and Host online state is the caller's
 * responsibility only after this function returns.
 */
export async function negotiateCodexAppServer(input: {
  transport: CodexAppServerInitializationTransport;
  capabilities: Record<string, boolean>;
  timeoutMs: number;
  timing: CompatibilityTiming;
  onChecking?: (report: CodexAppServerCompatibilityReport) => void;
}): Promise<CodexAppServerInitializationOutcome> {
  const declaredCapabilities = Object.entries(input.capabilities)
    .filter(([, enabled]) => enabled)
    .map(([name]) => name);
  const checking = {
    ...startCodexAppServerCompatibility(declaredCapabilities, input.timing),
    transportConnected: true,
  };
  input.onChecking?.(checking);
  try {
    const raw = await input.transport.request<unknown>(
      "initialize",
      {
        clientInfo: { name: "codex_hub", title: "codex-hub", version: "0.1.0" },
        capabilities: input.capabilities,
      },
      input.timeoutMs,
    );
    if (input.transport.closed) throw new Error("connection closed during initialization");
    const assessed = assessCodexAppServerInitializeResult(
      raw,
      declaredCapabilities,
      input.timing,
    );
    if (!assessed.ok) throw new CodexAppServerCompatibilityError(assessed.report);
    input.transport.notify("initialized", {});
    if (input.transport.closed) {
      throw new Error("connection closed while sending initialized");
    }
    return { report: assessed.report, result: assessed.result };
  } catch (error) {
    if (error instanceof CodexAppServerCompatibilityError) throw error;
    throw new CodexAppServerCompatibilityError(
      codexAppServerCompatibilityFailure(error, declaredCapabilities, input.timing),
    );
  }
}
