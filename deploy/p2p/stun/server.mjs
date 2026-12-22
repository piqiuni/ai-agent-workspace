import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  loadStunConfig,
  StunConfigError,
  summarizeConfig,
} from "./config.mjs";
import { StunService, StunServiceError } from "./service.mjs";

const LOG_RANK = { error: 0, warn: 1, info: 2 };

function emit(stream, level, event, fields = {}) {
  stream.write(
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      event,
      ...fields,
    })}\n`,
  );
}

function createLogger(config, stdout, stderr) {
  const threshold = LOG_RANK[config.logging.level];
  return (level, event, fields = {}) => {
    if (LOG_RANK[level] > threshold) return;
    const stream = level === "info" ? stdout : stderr;
    emit(stream, level, event, fields);
  };
}

function stableCode(error, fallback) {
  return error instanceof StunConfigError || error instanceof StunServiceError
    ? error.code
    : fallback;
}

export async function runServer({
  argv = process.argv.slice(2),
  env = process.env,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  if (argv.length > 1 || (argv.length === 1 && argv[0] !== "--check-config")) {
    emit(stderr, "error", "stun_startup_failed", { code: "unsupported_argument" });
    return 2;
  }

  let config;
  try {
    config = loadStunConfig(env.SOVREL_STUN_CONFIG_FILE);
  } catch (error) {
    emit(stderr, "error", "stun_startup_failed", {
      code: stableCode(error, "config_unreadable"),
    });
    return 2;
  }

  const log = createLogger(config, stdout, stderr);
  if (argv[0] === "--check-config") {
    log("info", "stun_config_valid", summarizeConfig(config));
    return 0;
  }

  let resolveFinished;
  const finished = new Promise((resolve) => {
    resolveFinished = resolve;
  });
  let shuttingDown = false;
  let service;

  const shutdown = async (exitCode) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      if (service) {
        await service.stop();
        log("info", "stun_stopped", { counts: service.stats() });
      }
    } catch {
      log("error", "stun_runtime_failed", { code: "shutdown_failed" });
    } finally {
      resolveFinished(exitCode);
    }
  };

  service = new StunService({
    config,
    log,
    onFatal: () => {
      void shutdown(1);
    },
  });

  try {
    await service.start();
  } catch (error) {
    log("error", "stun_startup_failed", {
      code: stableCode(error, "service_start_failed"),
    });
    return 1;
  }

  const onSignal = () => {
    void shutdown(0);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  log("info", "stun_started", summarizeConfig(config));

  const exitCode = await finished;
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  return exitCode;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const current = path.resolve(fileURLToPath(import.meta.url));
  const entry = path.resolve(process.argv[1]);
  return process.platform === "win32"
    ? current.toLowerCase() === entry.toLowerCase()
    : current === entry;
}

if (isMainModule()) {
  runServer()
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      emit(process.stderr, "error", "stun_startup_failed", { code: "unhandled_startup_error" });
      process.exitCode = 1;
    });
}
