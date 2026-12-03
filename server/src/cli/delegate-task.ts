import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { forbiddenPlanEntryField } from "../delegationPlanEntryContract.js";

/**
 * Plan-only CLI entry for the internal delegation route. It never copies a
 * browser cookie and never sends dispatch, execution or approval authority.
 */

class CliError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 2) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

interface CliOptions {
  planOnly: boolean;
  tokenFile: string;
  gateway: string;
  request: string;
  idempotencyKey?: string;
}

function parseArgs(argv: string[]): CliOptions {
  const values: Record<string, string> = {};
  let planOnly = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--plan-only") {
      planOnly = true;
      continue;
    }
    if (arg === "--token-file" || arg === "--gateway" || arg === "--request" || arg === "--idempotency-key") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new CliError(`${arg} requires a value`);
      }
      values[arg] = value;
      index += 1;
      continue;
    }
    throw new CliError(`unknown argument: ${arg}`);
  }
  if (!planOnly) throw new CliError("--plan-only is required; this entry has no execution mode");
  const tokenFile = values["--token-file"];
  if (!tokenFile) throw new CliError("--token-file is required");
  const request = values["--request"];
  if (!request) throw new CliError("--request is required");
  return {
    planOnly,
    tokenFile,
    gateway: values["--gateway"] ?? `http://127.0.0.1:${process.env.PORT ?? "8060"}`,
    request,
    idempotencyKey: values["--idempotency-key"],
  };
}

function isLoopbackHostname(hostname: string): boolean {
  const value = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return value === "localhost" || value === "::1" || /^127(?:\.\d{1,3}){3}$/.test(value);
}

function endpointOf(gateway: string): URL {
  let url: URL;
  try {
    url = new URL(gateway);
  } catch {
    throw new CliError("--gateway must be an absolute URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CliError("--gateway must use http or https");
  }
  if (!isLoopbackHostname(url.hostname)) {
    throw new CliError("--gateway must be a loopback address");
  }
  url.pathname = "/internal/v1/delegation-plans";
  url.search = "";
  url.hash = "";
  return url;
}

function tokenFromFile(tokenFile: string): string {
  const absolute = path.resolve(tokenFile);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(absolute);
  } catch {
    throw new CliError(`token file does not exist: ${absolute}`);
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new CliError("token file must be a regular file");
  }
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    throw new CliError("token file must not be readable by group or others");
  }
  const base = path.basename(absolute);
  if (!base.endsWith(".token")) throw new CliError("token file name must end with .token");
  const nonce = base.slice(0, -".token".length);
  if (!/^[0-9a-f]{64}$/.test(nonce)) {
    throw new CliError("token file name must contain a capability nonce");
  }
  const content = fs.readFileSync(absolute, "utf8");
  if (!content.trim()) throw new CliError("token file is empty");
  return nonce;
}

async function requestBody(specifier: string): Promise<Record<string, unknown>> {
  let raw: string;
  if (specifier === "-") {
    raw = await new Promise<string>((resolve, reject) => {
      let data = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        data += chunk;
      });
      process.stdin.once("end", () => resolve(data));
      process.stdin.once("error", reject);
    });
  } else if (specifier.trimStart().startsWith("{")) {
    raw = specifier;
  } else {
    try {
      raw = fs.readFileSync(path.resolve(specifier), "utf8");
    } catch {
      throw new CliError(`request file does not exist: ${path.resolve(specifier)}`);
    }
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new CliError("--request must be a JSON object or a path to one");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new CliError("--request must be a JSON object");
  }
  const candidate = body as Record<string, unknown>;
  if (!candidate.target || typeof candidate.target !== "object" || Array.isArray(candidate.target)) {
    throw new CliError("request.target is required");
  }
  const forbidden = forbiddenPlanEntryField(candidate);
  if (forbidden) throw new CliError(`request field is not allowed: ${forbidden.field}`);
  return candidate;
}

function unlinkConsumedToken(tokenFile: string): void {
  try {
    fs.unlinkSync(path.resolve(tokenFile));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function runDelegateTaskCli(argv: string[]): Promise<number> {
  try {
    const options = parseArgs(argv);
    const token = tokenFromFile(options.tokenFile);
    const endpoint = endpointOf(options.gateway);
    const body = await requestBody(options.request);
    const idempotencyKey = options.idempotencyKey ?? crypto.randomUUID();

    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify(body),
        redirect: "error",
      });
    } catch (error) {
      // A failed transport did not consume the capability yet; keep the file.
      throw new CliError(`Gateway request failed: ${(error as Error).message}`, 1);
    }

    // The Gateway consumes on first receipt. Mirror that locally for every
    // completed response, including validation failures.
    unlinkConsumedToken(options.tokenFile);

    const text = await response.text();
    let payload: unknown = text;
    try {
      payload = JSON.parse(text);
    } catch {
      /* keep text */
    }
    if (response.status !== 201) {
      process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
      return 1;
    }
    if (
      !payload ||
      typeof payload !== "object" ||
      (payload as Record<string, unknown>).executionMode !== "preview_only" ||
      (payload as Record<string, unknown>).requiresUserConfirmation !== true
    ) {
      throw new CliError("Gateway did not return a plan-only preview", 1);
    }
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof CliError) {
      process.stderr.write(`delegate-task: ${error.message}\n`);
      return error.exitCode;
    }
    process.stderr.write(`delegate-task: ${(error as Error).message}\n`);
    return 1;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = await runDelegateTaskCli(process.argv.slice(2));
}
