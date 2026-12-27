import { spawn } from "node:child_process";
import { resolveActiveAgyRelayEnv } from "../../accounts/relayStations.js";
import { BoundedCache } from "../../boundedCache.js";
import type { HostConfig, HostRow } from "../../db.js";
import { resolveProviderBinary } from "../../providerBinaries.js";
import { runRemoteAsync, type RemoteAsyncResult } from "../../rpc/host-remote-exec.js";
import { discoverLocalAgySessions } from "../../sessions/localAgySessions.js";
import { getAcpSessionModels } from "../acp/commands.js";
import { listAcpSessionsForHost } from "../acp/sessionStore.js";
import { prepareWindowsSpawn } from "../windowsShim.js";

export interface DiscoveredAgyModel {
  id: string;
  displayName: string;
  description: string | null;
  isDefault: boolean;
  defaultReasoningEffort: string | null;
  supportedReasoningEfforts: string[];
}

export type AgyModelsCliRunner = (
  host: HostConfig,
  timeoutMs: number,
) => Promise<{ ok: boolean; stdout: string }>;

const MODEL_CACHE_TTL_MS = 5 * 60_000;
const LOCAL_CLI_TIMEOUT_MS = 6_000;
const SSH_CLI_TIMEOUT_MS = 8_000;
const SAFE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]/g;
const EFFORT_SUFFIXES = ["xhigh", "high", "medium", "low", "max", "none"] as const;
const DEFAULT_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

interface CacheEntry {
  at: number;
  models: DiscoveredAgyModel[];
}

const modelCache = new BoundedCache<string, CacheEntry>({ maxEntries: 128 });
const inFlight = new Map<string, Promise<DiscoveredAgyModel[]>>();

export function clearAgyModelsCache(): void {
  modelCache.clear();
  inFlight.clear();
}

function inferEffortFromModelId(id: string): string | null {
  const lower = id.toLowerCase();
  for (const suffix of EFFORT_SUFFIXES) {
    if (lower.endsWith(`-${suffix}`)) return suffix;
  }
  if (lower.includes("orchestrator-neon") || lower.includes("neon")) return "high";
  return "medium";
}

function toModelInfo(id: string, displayName?: string | null, description?: string | null): DiscoveredAgyModel {
  const effort = inferEffortFromModelId(id);
  const efforts = effort === "none" ? ["none", ...DEFAULT_EFFORTS] : [...DEFAULT_EFFORTS];
  return {
    id,
    displayName: (displayName ?? "").trim() || id,
    description: description?.trim() || null,
    isDefault: false,
    defaultReasoningEffort: effort,
    supportedReasoningEfforts: efforts,
  };
}

/**
 * Parses `agy models` stdout (`Fetching available models...` followed by
 * `<modelId>\t<Display Name>` rows) into normalized ModelInfo records.
 */
export function parseAgyModelsOutput(stdout: string): DiscoveredAgyModel[] {
  const cleaned = String(stdout ?? "").replace(ANSI_ESCAPE_RE, "");
  const models: DiscoveredAgyModel[] = [];
  const seen = new Set<string>();
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line) || /^loading\b/i.test(line) || /^available models/i.test(line)) {
      continue;
    }
    const tabIdx = line.indexOf("\t");
    let id = "";
    let label = "";
    if (tabIdx > 0) {
      id = line.slice(0, tabIdx).trim();
      label = line.slice(tabIdx + 1).trim();
    } else {
      const parts = line.split(/\s{2,}/);
      id = (parts[0] ?? "").trim();
      label = parts.slice(1).join(" ").trim();
    }
    if (!id || !SAFE_MODEL_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    models.push(toModelInfo(id, label || id));
  }
  if (models.length > 0 && !models.some((m) => m.isDefault)) {
    const preferred =
      models.find((m) => m.id === "gemini-4-neon-high") ??
      models.find((m) => m.id === "claude-sonnet-4-6") ??
      models[0]!;
    preferred.isDefault = true;
  }
  return models;
}

async function runLocalAgyModels(config: HostConfig, timeoutMs: number): Promise<{ ok: boolean; stdout: string }> {
  const binary = (resolveProviderBinary(config, "agy") || "agy").trim();
  const spec = prepareWindowsSpawn(binary, ["models"]);
  const relayEnv = resolveActiveAgyRelayEnv();
  const childEnv = Object.keys(relayEnv).length > 0 ? { ...process.env, ...relayEnv } : process.env;

  return await new Promise((resolve) => {
    let stdout = "";
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, stdout });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(spec.command, [...spec.args], {
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: spec.shell,
      });
    } catch {
      finish(false);
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* best effort timeout termination */
      }
      finish(false);
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < 128_000) stdout += chunk;
    });
    child.once("error", () => finish(false));
    child.once("close", (code) => finish(code === 0 && stdout.trim().length > 0));
  });
}

async function runSshAgyModels(
  config: HostConfig,
  timeoutMs: number,
  runner?: (config: HostConfig, command: string[], timeoutMs?: number, connectTimeoutSeconds?: number) => Promise<RemoteAsyncResult>,
): Promise<{ ok: boolean; stdout: string }> {
  const bin = (config.agyBin || "agy").trim();
  const run = runner ?? runRemoteAsync;
  try {
    const result = await run(config, [bin, "models"], timeoutMs, 6);
    return { ok: result.ok && result.stdout.trim().length > 0, stdout: result.stdout };
  } catch {
    return { ok: false, stdout: "" };
  }
}

function collectAcpAndTranscriptModels(userId: string, host: HostRow): DiscoveredAgyModel[] {
  const merged: DiscoveredAgyModel[] = [];
  const seen = new Set<string>();
  const add = (id: string, name?: string | null, description?: string | null, isDefault = false) => {
    const trimmed = id.trim();
    if (!trimmed || !SAFE_MODEL_ID_RE.test(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    const info = toModelInfo(trimmed, name, description);
    if (isDefault) info.isDefault = true;
    merged.push(info);
  };

  for (const state of listAcpSessionsForHost(userId, host.id)) {
    const meta = getAcpSessionModels(state);
    for (const model of meta.availableModels) {
      add(model.modelId, model.name, model.description, model.modelId === meta.currentModelId);
    }
    const modelOpt = state.configOptions.find(
      (opt) => opt.category === "model" || opt.id.toLowerCase() === "model",
    );
    if (modelOpt?.type === "select" && modelOpt.options) {
      for (const opt of modelOpt.options) {
        add(opt.value, opt.name, opt.description, opt.value === modelOpt.currentValue);
      }
    }
  }

  if (host.config.kind === "local") {
    try {
      for (const session of discoverLocalAgySessions({ limit: 80 })) {
        if (session.model) add(session.model, session.model);
      }
    } catch {
      /* transcript discovery is strictly best-effort */
    }
  }

  return merged;
}

export function mergeDiscoveredAgyModels(
  cliModels: readonly DiscoveredAgyModel[],
  extraModels: readonly DiscoveredAgyModel[],
): DiscoveredAgyModel[] {
  const out: DiscoveredAgyModel[] = [];
  const seen = new Set<string>();
  for (const model of [...cliModels, ...extraModels]) {
    if (!model.id || seen.has(model.id)) continue;
    seen.add(model.id);
    out.push({ ...model });
  }
  if (out.length > 0 && !out.some((m) => m.isDefault)) {
    out[0]!.isDefault = true;
  }
  return out;
}

async function fetchLiveCliModels(
  host: HostRow,
  cliRunner?: AgyModelsCliRunner,
): Promise<DiscoveredAgyModel[]> {
  if (cliRunner) {
    const timeout = host.config.kind === "ssh" ? SSH_CLI_TIMEOUT_MS : LOCAL_CLI_TIMEOUT_MS;
    const res = await cliRunner(host.config, timeout).catch(() => ({ ok: false, stdout: "" }));
    return res.ok ? parseAgyModelsOutput(res.stdout) : [];
  }
  if (host.config.kind === "local") {
    const res = await runLocalAgyModels(host.config, LOCAL_CLI_TIMEOUT_MS);
    return res.ok ? parseAgyModelsOutput(res.stdout) : [];
  }
  if (host.config.kind === "ssh") {
    const res = await runSshAgyModels(host.config, SSH_CLI_TIMEOUT_MS);
    return res.ok ? parseAgyModelsOutput(res.stdout) : [];
  }
  return [];
}

/**
 * Discovers live AGY models for a host with a 5-minute SWR cache, merging
 * `agy models` CLI stdout, live ACP session models, and observed local transcripts.
 */
export async function discoverAgyModels(
  userId: string,
  host: HostRow,
  options: {
    now?: number;
    force?: boolean;
    cliRunner?: AgyModelsCliRunner;
    skipTranscripts?: boolean;
  } = {},
): Promise<DiscoveredAgyModel[]> {
  const now = options.now ?? Date.now();
  const key = host.id;
  const cached = options.force ? undefined : modelCache.get(key);
  const extras = options.skipTranscripts ? [] : collectAcpAndTranscriptModels(userId, host);

  const refresh = async (): Promise<DiscoveredAgyModel[]> => {
    const existing = inFlight.get(key);
    if (existing) return existing;
    const task = (async () => {
      const cli = await fetchLiveCliModels(host, options.cliRunner);
      if (cli.length > 0) {
        modelCache.set(key, { at: Date.now(), models: cli });
      }
      return cli;
    })().finally(() => {
      if (inFlight.get(key) === task) inFlight.delete(key);
    });
    inFlight.set(key, task);
    return task;
  };

  if (cached) {
    const isFresh = now - cached.at < MODEL_CACHE_TTL_MS;
    if (!isFresh) {
      void refresh().catch(() => undefined);
    }
    return mergeDiscoveredAgyModels(cached.models, extras);
  }

  const cliModels = await refresh();
  return mergeDiscoveredAgyModels(cliModels, extras);
}
