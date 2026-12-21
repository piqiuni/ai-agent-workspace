import { parentPort, workerData } from "node:worker_threads";
import type { HostRow } from "../db/hosts.js";
import { collectLocalAgyUsage } from "./collectorAgy.js";
import { collectLocalClaudeUsage } from "./collectorClaude.js";
import { collectLocalCodexUsage } from "./collectorCodex.js";
import type { HostCollectionResult, UsageCursorMap } from "./types.js";

export type LocalUsageProvider = "codex" | "claude-code" | "agy";

export interface LocalUsageWorkerInput {
  provider: LocalUsageProvider;
  host: HostRow;
  cursors: UsageCursorMap;
}

if (!parentPort) {
  throw new Error("local usage worker requires a parent port");
}

const input = workerData as LocalUsageWorkerInput;
try {
  let result: HostCollectionResult;
  if (input.provider === "codex") {
    result = collectLocalCodexUsage(input.host, input.cursors);
  } else if (input.provider === "claude-code") {
    result = collectLocalClaudeUsage(input.host, input.cursors);
  } else {
    result = collectLocalAgyUsage(input.host, input.cursors);
  }
  parentPort.postMessage({ ok: true, result });
} catch {
  parentPort.postMessage({
    ok: false,
    error: "local usage scan failed",
  });
}
