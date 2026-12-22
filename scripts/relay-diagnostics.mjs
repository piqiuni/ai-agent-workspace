#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SENSITIVE_KEYS = new Set([
  "routeId",
  "gatewayCredentialSha256",
  "mobileCredentialSha256",
  "certFile",
  "keyFile",
  "sharedSecretFile",
]);

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function emit(value, stream = process.stdout) {
  stream.write(`${JSON.stringify(value, null, 2)}\n`);
}

function collectSensitiveValues(value, out = [], key = "") {
  if (Array.isArray(value)) {
    for (const item of value) collectSensitiveValues(item, out, key);
    return out;
  }
  if (value && typeof value === "object") {
    for (const [entryKey, entryValue] of Object.entries(value)) {
      collectSensitiveValues(entryValue, out, entryKey);
    }
    return out;
  }
  if (typeof value === "string" && SENSITIVE_KEYS.has(key)) out.push(value);
  return out;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function redactDiagnosticText(raw, sensitiveValues = []) {
  let text = String(raw);
  const values = [...new Set(sensitiveValues)]
    .filter((value) => typeof value === "string" && value.length >= 4)
    .sort((left, right) => right.length - left.length);
  for (const value of values) {
    text = text.replace(new RegExp(escapeRegExp(value), "g"), "[REDACTED]");
  }
  text = text
    .replace(
      /-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g,
      "[REDACTED_PEM]",
    )
    .replace(
      /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi,
      "$1[REDACTED]@",
    )
    .replace(
      /([?&](?:token|access_token|refresh_token|credential|key|secret|signature|password)=)[^&#\s]*/gi,
      "$1[REDACTED]",
    )
    .replace(
      /\b(authorization\s*[:=]\s*)(?:Bearer|Basic|Token)?\s*[^\s,\r\n]+/gi,
      "$1[REDACTED]",
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(
      /\b(x-sovrel-relay-(?:signature|nonce)\s*[:=]\s*)[^\s,\r\n]+/gi,
      "$1[REDACTED]",
    )
    .replace(
      /((?:"?(?:token|accessToken|access_token|refreshToken|refresh_token|credential|password|secret|signature|nonce)"?\s*[:=]\s*"?))([^",\r\n}\s]+)/gi,
      "$1[REDACTED]",
    )
    .replace(/\b[a-f0-9]{64}\b/gi, "[REDACTED_SHA256]")
    .replace(
      /\b(?=[A-Za-z0-9_-]{32,}\b)(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{32,}\b/g,
      "[REDACTED_TOKEN]",
    );
  return text;
}

function parseComposePs(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return trimmed
      .split(/\r?\n/)
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      });
  }
}

function summarizeService(record) {
  if (!record || typeof record !== "object") return null;
  const item = record;
  const health =
    typeof item.Health === "string"
      ? item.Health
      : item.Health && typeof item.Health === "object" && typeof item.Health.Status === "string"
        ? item.Health.Status
        : "none";
  return {
    service: typeof item.Service === "string" ? item.Service : "unknown",
    state: typeof item.State === "string" ? item.State.toLowerCase() : "unknown",
    health: health.toLowerCase(),
    exitCode: typeof item.ExitCode === "number" ? item.ExitCode : null,
  };
}

function dockerComposeArgs(args, composeFile, envFile, project) {
  const resolvedCompose = path.resolve(composeFile);
  const resolvedEnv = envFile ? path.resolve(envFile) : null;
  return [
    "compose",
    "-f",
    resolvedCompose,
    ...(resolvedEnv ? ["--env-file", resolvedEnv] : []),
    ...(project ? ["-p", project] : []),
    ...args,
  ];
}

function runDocker(args, timeout = 20_000) {
  return spawnSync("docker", args, {
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(
      [
        "usage: node scripts/relay-diagnostics.mjs --config <relay.json>",
        "       [--health-url <url>] [--compose-file <compose.yaml>]",
        "       [--env-file <relay.env>] [--project <compose-project>] [--logs]",
        "",
      ].join("\n"),
    );
    return;
  }

  const configFile = option(args, "--config");
  if (!configFile) {
    emit({ ok: false, code: "config_required", message: "--config <path> is required" }, process.stderr);
    process.exitCode = 2;
    return;
  }

  const configModule = await import(
    pathToFileURL(path.join(root, "relay", "dist", "src", "selfHostConfig.js")).href
  );
  const healthModule = await import(
    pathToFileURL(path.join(root, "relay", "dist", "src", "healthcheck.js")).href
  );

  const resolvedConfig = path.resolve(configFile);
  const sensitive = [resolvedConfig];
  try {
    const rawConfig = JSON.parse(readFileSync(resolvedConfig, "utf8"));
    collectSensitiveValues(rawConfig, sensitive);
  } catch {
    /* the strict loader below reports only a stable sanitized error */
  }

  let config;
  try {
    config = configModule.loadSelfHostConfig(resolvedConfig);
  } catch (error) {
    const known = error instanceof configModule.SelfHostConfigError;
    emit(
      {
        ok: false,
        code: known ? error.code : "config_invalid",
        ...(known ? { path: error.path, message: redactDiagnosticText(error.message, sensitive) } : {}),
      },
      process.stderr,
    );
    process.exitCode = 1;
    return;
  }

  const summary = configModule.summarizeSelfHostConfig(config);
  const defaultScheme = config.listen.tls ? "https" : "http";
  const healthUrl =
    option(args, "--health-url") ??
    `${defaultScheme}://127.0.0.1:${config.listen.port}/readyz`;
  const health = await healthModule.checkRelayHealth({
    url: healthUrl,
    timeoutMs: 3000,
    allowSelfSignedLoopback: true,
  });

  const composeFile = option(args, "--compose-file");
  const envFile = option(args, "--env-file");
  const project = option(args, "--project");
  if (composeFile) sensitive.push(path.resolve(composeFile));
  if (envFile) sensitive.push(path.resolve(envFile));
  const includeLogs = args.includes("--logs");
  let compose = { requested: false, available: false, services: [] };
  let logs;

  if (composeFile) {
    compose = { requested: true, available: false, services: [] };
    if (!existsSync(path.resolve(composeFile))) {
      compose.reason = "compose_file_missing";
    } else {
      const ps = runDocker(
        dockerComposeArgs(["ps", "--all", "--format", "json"], composeFile, envFile, project),
      );
      if (ps.status === 0) {
        compose.available = true;
        compose.services = parseComposePs(ps.stdout)
          .map(summarizeService)
          .filter(Boolean);
      } else {
        compose.reason = "docker_compose_ps_failed";
        compose.error = redactDiagnosticText(
          `${ps.stderr ?? ""}${ps.error?.message ?? ""}`,
          sensitive,
        ).trim();
      }
      if (includeLogs) {
        const rawLogs = runDocker(
          dockerComposeArgs(
            ["logs", "--no-color", "--timestamps", "relay"],
            composeFile,
            envFile,
            project,
          ),
          30_000,
        );
        if (rawLogs.status === 0) {
          const raw = `${rawLogs.stdout ?? ""}${rawLogs.stderr ?? ""}`;
          const redacted = redactDiagnosticText(raw, sensitive);
          logs = {
            lines: raw.length === 0 ? 0 : raw.replace(/\r?\n$/, "").split(/\r?\n/).length,
            redactionApplied: redacted !== raw,
            redacted,
          };
        } else {
          logs = { lines: 0, redactionApplied: false, error: "docker_compose_logs_failed" };
        }
      }
    }
  }

  const servicesHealthy =
    !compose.requested ||
    (compose.available &&
      compose.services.length > 0 &&
      compose.services.every(
        (service) =>
          service.state === "running" &&
          !["unhealthy", "starting"].includes(service.health),
      ));
  const ok = health.ok && servicesHealthy;

  emit({
    ok,
    config: { summary },
    health,
    compose,
    ...(logs ? { logs } : {}),
  });
  if (!ok) process.exitCode = 1;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const entry = pathToFileURL(path.resolve(process.argv[1])).href;
  const current = import.meta.url;
  return process.platform === "win32"
    ? entry.toLowerCase() === current.toLowerCase()
    : entry === current;
}

if (isMainModule()) {
  main().catch((error) => {
    emit(
      {
        ok: false,
        code: "diagnostics_failed",
        message: redactDiagnosticText(error instanceof Error ? error.message : "unknown error"),
      },
      process.stderr,
    );
    process.exitCode = 1;
  });
}
