import path from "node:path";
import { pathToFileURL } from "node:url";
import { PublicConfigError, type PublicRelayConfigSummary } from "./publicConfig.js";
import {
  backupPublicRelayState,
  restorePublicRelayState,
  rotatePublicRelayPushKey,
  validatePublicRelayDeployment,
  type PublicRelayBackupSummary,
  type PublicRelayKeyRotationSummary,
  type PublicRelayRestoreSummary,
} from "./adminOperations.js";
import { BackupError } from "./backup.js";
import { PublicKeyRotationError } from "./keyRotation.js";
import { PublicRelayServiceError } from "./publicService.js";
import { PublicStateStoreError } from "./stateStore.js";
import { PublicRelayError } from "../control/validation.js";

export const PUBLIC_ADMIN_USAGE = [
  "Usage:",
  "  publicAdmin.js validate --config <file>",
  "  publicAdmin.js backup --config <file> --output <file>",
  "  publicAdmin.js restore --config <file> --backup <file> --target <file> [--replace]",
  "  publicAdmin.js rotate-push-key --config <file> --old-key-file <file> --new-key-file <file> [--replace]",
  "  publicAdmin.js --help",
].join("\n");

type AdminCommand = "backup" | "restore" | "rotate-push-key" | "validate";

export interface PublicAdminRuntime {
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  readonly now?: () => number;
}

export interface PublicAdminSuccess {
  readonly ok: true;
  readonly exitCode: 0;
  readonly command: AdminCommand | "help";
  readonly result?: PublicRelayConfigSummary | PublicRelayBackupSummary | PublicRelayRestoreSummary | PublicRelayKeyRotationSummary;
}

export interface PublicAdminFailure {
  readonly ok: false;
  readonly exitCode: 1;
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly path?: string;
  };
}

export type PublicAdminCliResult = PublicAdminSuccess | PublicAdminFailure;

class CliUsageError extends Error {
  readonly code = "invalid_arguments";

  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

interface CommandSpec {
  readonly valueOptions: readonly string[];
  readonly required: readonly string[];
  readonly flagOptions?: readonly string[];
}

const COMMANDS: Readonly<Record<AdminCommand, CommandSpec>> = Object.freeze({
  validate: { valueOptions: ["--config"], required: ["--config"] },
  backup: {
    valueOptions: ["--config", "--output"],
    required: ["--config", "--output"],
  },
  restore: {
    valueOptions: ["--config", "--backup", "--target"],
    required: ["--config", "--backup", "--target"],
    flagOptions: ["--replace"],
  },
  "rotate-push-key": {
    valueOptions: ["--config", "--old-key-file", "--new-key-file"],
    required: ["--config", "--old-key-file", "--new-key-file"],
    flagOptions: ["--replace"],
  },
});

function isCommand(value: string): value is AdminCommand {
  return Object.hasOwn(COMMANDS, value);
}

function parseCommand(
  command: AdminCommand,
  args: readonly string[],
): {
  readonly values: ReadonlyMap<string, string>;
  readonly flags: ReadonlySet<string>;
} {
  const spec = COMMANDS[command];
  const allowedValues = new Set(spec.valueOptions);
  const allowedFlags = new Set(spec.flagOptions ?? []);
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (!token.startsWith("--")) {
      throw new CliUsageError("unexpected positional argument");
    }
    if (values.has(token) || flags.has(token)) {
      throw new CliUsageError("duplicate command option");
    }
    if (allowedFlags.has(token)) {
      flags.add(token);
      continue;
    }
    if (!allowedValues.has(token)) {
      throw new CliUsageError("unknown command option");
    }
    const value = args[index + 1];
    if (value === undefined || value.length === 0 || value.startsWith("--")) {
      throw new CliUsageError(`option ${token} requires a value`);
    }
    values.set(token, value);
    index += 1;
  }
  for (const required of spec.required) {
    if (!values.has(required)) {
      throw new CliUsageError(`missing required option ${required}`);
    }
  }
  return { values, flags };
}

function resolveFilePath(value: string): string {
  return path.resolve(value);
}

function safeErrorMessage(error: unknown): string {
  let message: string;
  if (
    error instanceof CliUsageError ||
    error instanceof PublicConfigError ||
    error instanceof BackupError ||
    error instanceof PublicKeyRotationError ||
    error instanceof PublicStateStoreError ||
    error instanceof PublicRelayServiceError ||
    error instanceof PublicRelayError
  ) {
    message = error.message;
  } else {
    return "command failed";
  }
  return message.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 240);
}

function safeErrorCode(error: unknown): string {
  if (error instanceof CliUsageError) return error.code;
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string" &&
    /^[A-Za-z][A-Za-z0-9_]{1,63}$/.test((error as { code: string }).code)
  ) {
    return (error as { code: string }).code;
  }
  return "admin_command_failed";
}

function safeErrorPath(error: unknown): string | undefined {
  if (!(error instanceof PublicConfigError)) return undefined;
  return /^[\w$.[\]]{1,120}$/.test(error.path) ? error.path : "$";
}

function formatFailure(error: unknown): PublicAdminFailure {
  const pathValue = safeErrorPath(error);
  return Object.freeze({
    ok: false,
    exitCode: 1,
    error: Object.freeze({
      code: safeErrorCode(error),
      message: safeErrorMessage(error),
      ...(pathValue === undefined ? {} : { path: pathValue }),
    }),
  });
}

function writeLine(write: (text: string) => void, text: string): void {
  write(`${text}\n`);
}

export function runPublicAdminCli(
  args: readonly string[],
  runtime: PublicAdminRuntime = {},
): PublicAdminCliResult {
  const stdout = runtime.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = runtime.stderr ?? ((text: string) => process.stderr.write(text));
  try {
    if (args.length === 1 && (args[0] === "--help" || args[0] === "-h" || args[0] === "help")) {
      writeLine(stdout, PUBLIC_ADMIN_USAGE);
      return Object.freeze({ ok: true, exitCode: 0, command: "help" });
    }
    if (args.length === 0) {
      throw new CliUsageError("missing command; use --help");
    }
    const commandArg = args[0]!;
    if (!isCommand(commandArg)) {
      throw new CliUsageError("unknown command; use --help");
    }
    if (args.slice(1).includes("--help") || args.slice(1).includes("-h")) {
      if (args.length !== 2) throw new CliUsageError("help cannot be combined with other arguments");
      writeLine(stdout, PUBLIC_ADMIN_USAGE);
      return Object.freeze({ ok: true, exitCode: 0, command: "help" });
    }
    const parsed = parseCommand(commandArg, args.slice(1));
    const now = runtime.now ?? Date.now;
    let result:
      | PublicRelayConfigSummary
      | PublicRelayBackupSummary
      | PublicRelayRestoreSummary
      | PublicRelayKeyRotationSummary;
    if (commandArg === "validate") {
      result = validatePublicRelayDeployment(
        resolveFilePath(parsed.values.get("--config")!),
        { now },
      );
    } else if (commandArg === "backup") {
      result = backupPublicRelayState(
        resolveFilePath(parsed.values.get("--config")!),
        resolveFilePath(parsed.values.get("--output")!),
        { now },
      );
    } else if (commandArg === "restore") {
      result = restorePublicRelayState(
        resolveFilePath(parsed.values.get("--config")!),
        resolveFilePath(parsed.values.get("--backup")!),
        resolveFilePath(parsed.values.get("--target")!),
        { now, replace: parsed.flags.has("--replace") },
      );
    } else {
      result = rotatePublicRelayPushKey(
        resolveFilePath(parsed.values.get("--config")!),
        resolveFilePath(parsed.values.get("--old-key-file")!),
        resolveFilePath(parsed.values.get("--new-key-file")!),
        { now, replace: parsed.flags.has("--replace") },
      );
    }
    const success: PublicAdminSuccess = Object.freeze({
      ok: true,
      exitCode: 0,
      command: commandArg,
      result,
    });
    writeLine(stdout, JSON.stringify(success));
    return success;
  } catch (error) {
    const failure = formatFailure(error);
    writeLine(stderr, JSON.stringify(failure));
    return failure;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && import.meta.url === pathToFileURL(entry).href;
}

if (isMainModule()) {
  const result = runPublicAdminCli(process.argv.slice(2));
  process.exitCode = result.exitCode;
}
