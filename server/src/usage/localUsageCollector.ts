import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { HostRow } from "../db/hosts.js";
import { runHostProbeTask } from "../hostProbeScheduler.js";
import type { HostCollectionResult, UsageCursorMap } from "./types.js";
import type { LocalUsageProvider, LocalUsageWorkerInput } from "./localUsageWorker.js";

const DEFAULT_LOCAL_USAGE_TIMEOUT_MS = 25_000;

function resolveWorkerUrl(): URL {
  if (import.meta.url.endsWith(".ts")) {
    const source = new URL("./localUsageWorker.ts", import.meta.url);
    if (fs.existsSync(fileURLToPath(source))) return source;
  }
  return new URL("./localUsageWorker.js", import.meta.url);
}

function runWorker(
  input: LocalUsageWorkerInput,
  signal: AbortSignal,
  workerUrl: URL,
): Promise<HostCollectionResult> {
  return new Promise((resolve, reject) => {
    const execArgv: string[] = [];
    for (let index = 0; index < process.execArgv.length; index += 1) {
      const arg = process.execArgv[index]!;
      if (arg === "--import" && process.execArgv[index + 1]) {
        execArgv.push(arg, process.execArgv[index + 1]!);
        index += 1;
      } else if (arg.startsWith("--import=")) {
        execArgv.push(arg);
      }
    }
    const worker = new Worker(workerUrl, {
      workerData: input,
      execArgv,
    });
    let settled = false;
    let lastPartial: HostCollectionResult | null = null;
    const finish = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      outcome();
    };
    const onAbort = () => {
      void worker.terminate().catch(() => undefined);
      if (lastPartial) {
        finish(() => resolve(lastPartial!));
        return;
      }
      finish(() =>
        reject(signal.reason ?? Object.assign(new Error("local usage scan cancelled"), { name: "AbortError" })),
      );
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    worker.on("message", (message: { ok?: boolean; partial?: boolean; result?: HostCollectionResult; error?: string }) => {
      if (message.partial && message.result) {
        lastPartial = message.result;
        return;
      }
      if (message.ok && message.result) {
        void worker.terminate().catch(() => undefined);
        finish(() => resolve(message.result!));
      } else {
        void worker.terminate().catch(() => undefined);
        if (lastPartial) {
          finish(() => resolve(lastPartial!));
        } else {
          finish(() => reject(new Error(message.error || "local usage scan failed")));
        }
      }
    });
    worker.once("error", () => finish(() => reject(new Error("local usage worker failed"))));
    worker.once("exit", (code) => {
      if (!settled) {
        finish(() =>
          reject(new Error(`local usage worker exited before result (${code})`)),
        );
      }
    });
  });
}

export async function collectLocalUsageInWorker(
  provider: LocalUsageProvider,
  host: HostRow,
  cursors: UsageCursorMap,
  options: { signal?: AbortSignal; timeoutMs?: number; workerUrl?: URL } = {},
): Promise<HostCollectionResult> {
  return runHostProbeTask(
    "usage-quota",
    (signal) =>
      runWorker(
        { provider, host, cursors },
        signal,
        options.workerUrl ?? resolveWorkerUrl(),
      ),
    {
      timeoutMs: options.timeoutMs ?? DEFAULT_LOCAL_USAGE_TIMEOUT_MS,
      signal: options.signal,
    },
  );
}
