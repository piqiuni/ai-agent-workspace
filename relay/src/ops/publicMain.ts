import type { EventEmitter } from "node:events";
import { pathToFileURL } from "node:url";
import { PublicRelayLogger } from "./logging.js";
import { loadPublicRelayService, type PublicRelayService } from "./publicService.js";

export interface PublicMainRuntime {
  readonly env?: NodeJS.ProcessEnv;
  readonly logger?: PublicRelayLogger;
  readonly signal?: AbortSignal;
  readonly signals?: Pick<EventEmitter, "off" | "once">;
  readonly installSignalHandlers?: boolean;
}

function safeErrorCode(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string" &&
    /^[A-Za-z][A-Za-z0-9_]{1,63}$/.test((error as { code: string }).code)
  ) {
    return (error as { code: string }).code;
  }
  return "startup_failed";
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

export async function runPublicMain(runtime: PublicMainRuntime = {}): Promise<number> {
  const env = runtime.env ?? process.env;
  const configFile = env.RELAY_PUBLIC_CONFIG_FILE?.trim();
  const fallbackLogger =
    runtime.logger ??
    new PublicRelayLogger({
      level: "info",
    });
  if (!configFile) {
    fallbackLogger.error("public_main_failed", {
      code: "config_file_missing",
      phase: "start",
      outcome: "failure",
    });
    return 1;
  }
  let service: PublicRelayService;
  try {
    service = loadPublicRelayService({
      configFile,
      ...(runtime.logger ? { logger: runtime.logger } : {}),
    });
  } catch (error) {
    fallbackLogger.error("public_main_failed", {
      code: safeErrorCode(error),
      phase: "config",
      outcome: "failure",
    });
    return 1;
  }

  const abort = new AbortController();
  const forwardAbort = (): void => abort.abort();
  if (runtime.signal?.aborted) abort.abort();
  else runtime.signal?.addEventListener("abort", forwardAbort, { once: true });

  const onSigint = (): void => {
    service.logger.info("shutdown_requested", {
      phase: "stopping",
      reason: "sigint",
      outcome: "success",
    });
    abort.abort();
  };
  const onSigterm = (): void => {
    service.logger.info("shutdown_requested", {
      phase: "stopping",
      reason: "sigterm",
      outcome: "success",
    });
    abort.abort();
  };
  const manageSignals = runtime.installSignalHandlers ?? true;
  const signals = runtime.signals ?? process;
  if (manageSignals) {
    signals.once("SIGINT", onSigint);
    signals.once("SIGTERM", onSigterm);
  }
  try {
    await service.start();
    await waitForAbort(abort.signal);
    await service.close();
    return 0;
  } catch (error) {
    service.logger.error("public_main_failed", {
      code: safeErrorCode(error),
      phase: service.phase === "started" ? "runtime" : "start",
      outcome: "failure",
    });
    try {
      await service.close();
    } catch {
      /* close failure is already reflected in the non-zero exit */
    }
    return 1;
  } finally {
    runtime.signal?.removeEventListener("abort", forwardAbort);
    if (manageSignals) {
      signals.off("SIGINT", onSigint);
      signals.off("SIGTERM", onSigterm);
    }
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && import.meta.url === pathToFileURL(entry).href;
}

if (isMainModule()) {
  void runPublicMain().then((exitCode) => {
    process.exitCode = exitCode;
  });
}
