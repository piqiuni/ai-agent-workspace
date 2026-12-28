import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseJsonStripBom, stripUtf8Bom } from "../jsonBom.js";
import type { ModelNetworkClass } from "../modelGateway/types.js";
import type { ClaudeAuthEnvField } from "./claudeAccounts.js";
import type { CodexWireApi } from "./codexAccounts.js";
import {
  createRelayStation,
  listRelayStationIndexEntries,
  maskRelayApiKey,
  updateRelayStation,
  type AgyRelayStatus,
  type RelayStationKind,
  type RelayStationsOptions,
  type RelayStationSummary,
  type RelayTargetId,
} from "./relayStations.js";
import { normalizeRelayRootUrl, validateAndClassifyRelayUrl } from "./relayUrlGuard.js";
import { ProviderAccountError } from "./types.js";

const MAX_DISCOVERY_FILE_BYTES = 512 * 1024;

export type LocalCliSourceType =
  | "codex-config"
  | "codex-auth"
  | "codex-oauth"
  | "claude-settings"
  | "claude-oauth"
  | "env";

export type LocalCliNonImportableReason =
  | "oauth_cli_only"
  | "missing_api_key"
  | "missing_base_url"
  | "invalid_url";

export interface LocalCliCandidateDto {
  candidateId: string;
  sourceType: LocalCliSourceType;
  configOriginLabel: string;
  label: string;
  kind: RelayStationKind;
  baseUrl: string | null;
  networkClass: ModelNetworkClass | null;
  wireApi: CodexWireApi;
  claudeAuthField: ClaudeAuthEnvField;
  defaultModel: string | null;
  targets: RelayTargetId[];
  maskedKeyHint: string | null;
  importable: boolean;
  nonImportableReason: LocalCliNonImportableReason | null;
  alreadyImportedStationId: string | null;
  keyDriftedFromImported: boolean;
}

export interface LocalCliDiscoveryOptions extends RelayStationsOptions {
  codexHome?: string;
  claudeHome?: string;
  env?: Readonly<Record<string, string | undefined>>;
}

interface InternalCandidate extends LocalCliCandidateDto {
  apiKey: string | null;
  keyFingerprint: string | null;
}

const STRICT_ENV_ALLOWLIST = new Set([
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",
  "OPENAI_MODEL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_MODEL",
  "GEMINI_API_KEY",
  "GOOGLE_GEMINI_BASE_URL",
  "GEMINI_MODEL",
]);

function readAllowlistedEnv(
  sourceEnv: Readonly<Record<string, string | undefined>>,
  key: string,
): string | null {
  if (!STRICT_ENV_ALLOWLIST.has(key)) return null;
  if (!Object.prototype.hasOwnProperty.call(sourceEnv, key)) return null;
  const raw = sourceEnv[key];
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function readSafeLocalText(filePath: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return null;
  if (stat.size > MAX_DISCOVERY_FILE_BYTES) return null;
  try {
    return stripUtf8Bom(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function readSafeLocalJson(filePath: string): Record<string, unknown> | null {
  const raw = readSafeLocalText(filePath);
  if (raw === null) return null;
  try {
    const parsed = parseJsonStripBom(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote === ch) {
      quote = null;
    } else if (!quote && (ch === '"' || ch === "'")) {
      quote = ch;
    } else if (!quote && ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlStringValue(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return null;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\")
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .trim();
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).trim();
  }
  return null;
}

interface ParsedCodexProvider {
  key: string;
  name: string | null;
  baseUrl: string | null;
  envKey: string | null;
  wireApi: CodexWireApi;
  bearerToken: string | null;
}

interface ParsedCodexToml {
  modelProvider: string | null;
  model: string | null;
  providers: ParsedCodexProvider[];
}

export function parseCodexTomlLite(tomlText: string): ParsedCodexToml {
  let modelProvider: string | null = null;
  let model: string | null = null;
  const providers = new Map<string, ParsedCodexProvider>();
  let currentProvider: ParsedCodexProvider | null = null;
  let inOtherTable = false;

  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const tableMatch = /^\[\s*(.+?)\s*\]$/.exec(line);
    if (tableMatch) {
      const header = tableMatch[1]!.trim();
      const providerMatch = /^model_providers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))$/.exec(
        header,
      );
      if (providerMatch) {
        const key = (providerMatch[1] ?? providerMatch[2] ?? providerMatch[3] ?? "").trim();
        let entry = providers.get(key);
        if (!entry) {
          entry = {
            key,
            name: null,
            baseUrl: null,
            envKey: null,
            wireApi: "responses",
            bearerToken: null,
          };
          providers.set(key, entry);
        }
        currentProvider = entry;
        inOtherTable = false;
      } else {
        currentProvider = null;
        inOtherTable = true;
      }
      continue;
    }

    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const field = line.slice(0, eqIdx).trim();
    const val = parseTomlStringValue(line.slice(eqIdx + 1));
    if (val === null) continue;

    if (!currentProvider && !inOtherTable) {
      if (field === "model_provider") modelProvider = val || null;
      else if (field === "model") model = val || null;
    } else if (currentProvider) {
      if (field === "name") currentProvider.name = val || null;
      else if (field === "base_url") currentProvider.baseUrl = val || null;
      else if (field === "env_key") currentProvider.envKey = val || null;
      else if (field === "wire_api") {
        currentProvider.wireApi = val.toLowerCase() === "chat" ? "chat" : "responses";
      } else if (field === "experimental_bearer_token") {
        currentProvider.bearerToken = val || null;
      }
    }
  }
  return { modelProvider, model, providers: [...providers.values()] };
}

function candidateIdOf(
  sourceType: LocalCliSourceType,
  originLabel: string,
  baseUrl: string | null,
  extraKey = "",
): string {
  const hash = crypto
    .createHash("sha256")
    .update([sourceType, originLabel, baseUrl ?? "", extraKey].join("\0"), "utf8")
    .digest("hex")
    .slice(0, 16);
  return `cli-${hash}`;
}

function fingerprintApiKey(apiKey: string | null): string | null {
  if (!apiKey || !apiKey.trim()) return null;
  return crypto
    .createHash("sha256")
    .update(`sovrel-cli-key-fp:${apiKey.trim()}`, "utf8")
    .digest("hex");
}

function inspectUrl(rawUrl: string | null): {
  normalized: string | null;
  networkClass: ModelNetworkClass | null;
  valid: boolean;
} {
  if (!rawUrl || !rawUrl.trim()) {
    return { normalized: null, networkClass: null, valid: false };
  }
  try {
    const canonical = validateAndClassifyRelayUrl(rawUrl);
    return {
      normalized: normalizeRelayRootUrl(rawUrl),
      networkClass: canonical.networkClass,
      valid: true,
    };
  } catch {
    return { normalized: null, networkClass: null, valid: false };
  }
}

function classifyKind(
  normalizedUrl: string | null,
  networkClass: ModelNetworkClass | null,
  officialHosts: readonly string[],
): RelayStationKind {
  if (networkClass === "loopback") return "local";
  if (!normalizedUrl) return "relay";
  try {
    const host = new URL(normalizedUrl).hostname.toLowerCase();
    if (officialHosts.includes(host)) return "official";
  } catch {
    /* ignore */
  }
  return "relay";
}

function safeHostLabel(rawUrl: string): string {
  try {
    return new URL(rawUrl).host || rawUrl;
  } catch {
    return rawUrl;
  }
}

function resolveCandidate(input: {
  sourceType: LocalCliSourceType;
  originLabel: string;
  label: string;
  rawBaseUrl: string | null;
  apiKey: string | null;
  wireApi?: CodexWireApi;
  claudeAuthField?: ClaudeAuthEnvField;
  defaultModel?: string | null;
  targets: RelayTargetId[];
  officialHosts?: readonly string[];
  extraKey?: string;
  oauthOnly?: boolean;
}): InternalCandidate {
  if (input.oauthOnly) {
    return {
      candidateId: candidateIdOf(input.sourceType, input.originLabel, null, input.extraKey),
      sourceType: input.sourceType,
      configOriginLabel: input.originLabel,
      label: input.label,
      kind: "official",
      baseUrl: null,
      networkClass: null,
      wireApi: input.wireApi ?? "responses",
      claudeAuthField: input.claudeAuthField ?? "ANTHROPIC_AUTH_TOKEN",
      defaultModel: null,
      targets: input.targets,
      maskedKeyHint: null,
      importable: false,
      nonImportableReason: "oauth_cli_only",
      alreadyImportedStationId: null,
      keyDriftedFromImported: false,
      apiKey: null,
      keyFingerprint: null,
    };
  }

  const urlInfo = inspectUrl(input.rawBaseUrl);
  const cleanKey = input.apiKey?.trim() || null;
  let nonImportableReason: LocalCliNonImportableReason | null = null;
  if (!input.rawBaseUrl?.trim()) nonImportableReason = "missing_base_url";
  else if (!urlInfo.valid) nonImportableReason = "invalid_url";
  else if (!cleanKey || cleanKey.length < 8) nonImportableReason = "missing_api_key";

  return {
    candidateId: candidateIdOf(
      input.sourceType,
      input.originLabel,
      urlInfo.normalized ?? input.rawBaseUrl,
      input.extraKey,
    ),
    sourceType: input.sourceType,
    configOriginLabel: input.originLabel,
    label: input.label,
    kind: classifyKind(urlInfo.normalized, urlInfo.networkClass, input.officialHosts ?? []),
    baseUrl: urlInfo.normalized,
    networkClass: urlInfo.networkClass,
    wireApi: input.wireApi ?? "responses",
    claudeAuthField: input.claudeAuthField ?? "ANTHROPIC_AUTH_TOKEN",
    defaultModel: input.defaultModel?.trim() || null,
    targets: input.targets,
    maskedKeyHint: cleanKey ? maskRelayApiKey(cleanKey) : null,
    importable: nonImportableReason === null,
    nonImportableReason,
    alreadyImportedStationId: null,
    keyDriftedFromImported: false,
    apiKey: cleanKey,
    keyFingerprint: fingerprintApiKey(cleanKey),
  };
}

function scanCandidatesInternal(opts: LocalCliDiscoveryOptions = {}): InternalCandidate[] {
  const codexHome =
    opts.codexHome ?? process.env.CODEX_HOME?.trim() ?? path.join(os.homedir(), ".codex");
  const claudeHome =
    opts.claudeHome ?? process.env.CLAUDE_CONFIG_DIR?.trim() ?? path.join(os.homedir(), ".claude");
  const sourceEnv = opts.env ?? process.env;
  const out: InternalCandidate[] = [];

  // 1. Codex config.toml + auth.json
  const codexAuth = readSafeLocalJson(path.join(codexHome, "auth.json"));
  const codexAuthApiKey =
    codexAuth && typeof codexAuth.OPENAI_API_KEY === "string" && codexAuth.OPENAI_API_KEY.trim()
      ? codexAuth.OPENAI_API_KEY.trim()
      : null;
  const codexHasOauth = Boolean(
    codexAuth &&
      codexAuth.tokens &&
      typeof codexAuth.tokens === "object" &&
      !Array.isArray(codexAuth.tokens),
  );
  const codexTomlText = readSafeLocalText(path.join(codexHome, "config.toml"));
  const codexToml = codexTomlText ? parseCodexTomlLite(codexTomlText) : null;

  if (codexToml) {
    for (const provider of codexToml.providers) {
      if (!provider.baseUrl) continue;
      const envKeyVal = provider.envKey ? readAllowlistedEnv(sourceEnv, provider.envKey) : null;
      const isActiveProvider =
        codexToml.modelProvider === provider.key || codexToml.providers.length === 1;
      const resolvedKey =
        provider.bearerToken ?? envKeyVal ?? (isActiveProvider ? codexAuthApiKey : null);
      out.push(
        resolveCandidate({
          sourceType: "codex-config",
          originLabel: "~/.codex/config.toml",
          label: provider.name || provider.key,
          rawBaseUrl: provider.baseUrl,
          apiKey: resolvedKey,
          wireApi: provider.wireApi,
          defaultModel: isActiveProvider ? codexToml.model : null,
          targets: ["codex"],
          officialHosts: ["api.openai.com"],
          extraKey: provider.key,
        }),
      );
    }
  }

  const activeProviderIsCustom = Boolean(
    codexToml?.modelProvider &&
      codexToml.providers.some((p) => p.key === codexToml.modelProvider && p.baseUrl),
  );
  if (codexHasOauth && !activeProviderIsCustom) {
    out.push(
      resolveCandidate({
        sourceType: "codex-oauth",
        originLabel: "~/.codex/auth.json",
        label: "Codex ChatGPT OAuth",
        rawBaseUrl: null,
        apiKey: null,
        targets: ["codex"],
        oauthOnly: true,
      }),
    );
  } else if (codexAuthApiKey && !activeProviderIsCustom) {
    out.push(
      resolveCandidate({
        sourceType: "codex-auth",
        originLabel: "~/.codex/auth.json",
        label: "OpenAI API Key",
        rawBaseUrl: "https://api.openai.com",
        apiKey: codexAuthApiKey,
        wireApi: "responses",
        defaultModel: codexToml?.model ?? null,
        targets: ["codex"],
        officialHosts: ["api.openai.com"],
      }),
    );
  }

  // 2. Claude settings.json / settings.local.json / .credentials.json
  for (const filename of ["settings.json", "settings.local.json"] as const) {
    const settings = readSafeLocalJson(path.join(claudeHome, filename));
    const settingsEnv =
      settings && settings.env && typeof settings.env === "object" && !Array.isArray(settings.env)
        ? (settings.env as Record<string, unknown>)
        : null;
    if (!settingsEnv) continue;
    const baseUrl =
      typeof settingsEnv.ANTHROPIC_BASE_URL === "string"
        ? settingsEnv.ANTHROPIC_BASE_URL.trim()
        : null;
    const authToken =
      typeof settingsEnv.ANTHROPIC_AUTH_TOKEN === "string"
        ? settingsEnv.ANTHROPIC_AUTH_TOKEN.trim()
        : null;
    const apiKey =
      typeof settingsEnv.ANTHROPIC_API_KEY === "string"
        ? settingsEnv.ANTHROPIC_API_KEY.trim()
        : null;
    const model =
      typeof settingsEnv.ANTHROPIC_MODEL === "string" ? settingsEnv.ANTHROPIC_MODEL.trim() : null;
    if (!baseUrl && !authToken && !apiKey) continue;
    const effectiveKey = apiKey || authToken || null;
    const authField: ClaudeAuthEnvField = apiKey ? "ANTHROPIC_API_KEY" : "ANTHROPIC_AUTH_TOKEN";
    out.push(
      resolveCandidate({
        sourceType: "claude-settings",
        originLabel: `~/.claude/${filename}`,
        label: baseUrl ? `Claude (${safeHostLabel(baseUrl)})` : "Anthropic API Key",
        rawBaseUrl: baseUrl || "https://api.anthropic.com",
        apiKey: effectiveKey,
        claudeAuthField: authField,
        defaultModel: model,
        targets: ["claude-code"],
        officialHosts: ["api.anthropic.com"],
      }),
    );
  }

  const claudeCreds = readSafeLocalJson(path.join(claudeHome, ".credentials.json"));
  if (claudeCreds && Object.keys(claudeCreds).length > 0) {
    out.push(
      resolveCandidate({
        sourceType: "claude-oauth",
        originLabel: "~/.claude/.credentials.json",
        label: "Claude Code OAuth",
        rawBaseUrl: null,
        apiKey: null,
        targets: ["claude-code"],
        oauthOnly: true,
      }),
    );
  }

  // 3. Strict 3-provider environment allowlist (never iterates Object.keys(env)).
  const openAiKey = readAllowlistedEnv(sourceEnv, "OPENAI_API_KEY");
  const openAiBase =
    readAllowlistedEnv(sourceEnv, "OPENAI_BASE_URL") ??
    readAllowlistedEnv(sourceEnv, "OPENAI_API_BASE");
  if (openAiKey || openAiBase) {
    out.push(
      resolveCandidate({
        sourceType: "env",
        originLabel: openAiKey ? "env:OPENAI_API_KEY" : "env:OPENAI_BASE_URL",
        label: openAiBase ? "OpenAI Env Relay" : "OpenAI Env API",
        rawBaseUrl: openAiBase ?? "https://api.openai.com",
        apiKey: openAiKey,
        wireApi: "responses",
        defaultModel: readAllowlistedEnv(sourceEnv, "OPENAI_MODEL"),
        targets: ["codex"],
        officialHosts: ["api.openai.com"],
      }),
    );
  }

  const anthropicApiKey = readAllowlistedEnv(sourceEnv, "ANTHROPIC_API_KEY");
  const anthropicAuthToken = readAllowlistedEnv(sourceEnv, "ANTHROPIC_AUTH_TOKEN");
  const anthropicBase = readAllowlistedEnv(sourceEnv, "ANTHROPIC_BASE_URL");
  if (anthropicApiKey || anthropicAuthToken || anthropicBase) {
    const keyName = anthropicApiKey
      ? "env:ANTHROPIC_API_KEY"
      : anthropicAuthToken
        ? "env:ANTHROPIC_AUTH_TOKEN"
        : "env:ANTHROPIC_BASE_URL";
    out.push(
      resolveCandidate({
        sourceType: "env",
        originLabel: keyName,
        label: anthropicBase ? "Anthropic Env Relay" : "Anthropic Env API",
        rawBaseUrl: anthropicBase ?? "https://api.anthropic.com",
        apiKey: anthropicApiKey ?? anthropicAuthToken,
        claudeAuthField: anthropicApiKey ? "ANTHROPIC_API_KEY" : "ANTHROPIC_AUTH_TOKEN",
        defaultModel: readAllowlistedEnv(sourceEnv, "ANTHROPIC_MODEL"),
        targets: ["claude-code"],
        officialHosts: ["api.anthropic.com"],
      }),
    );
  }

  const geminiKey = readAllowlistedEnv(sourceEnv, "GEMINI_API_KEY");
  const geminiBase = readAllowlistedEnv(sourceEnv, "GOOGLE_GEMINI_BASE_URL");
  if (geminiKey || geminiBase) {
    out.push(
      resolveCandidate({
        sourceType: "env",
        originLabel: geminiKey ? "env:GEMINI_API_KEY" : "env:GOOGLE_GEMINI_BASE_URL",
        label: geminiBase ? "Gemini Env Relay" : "Gemini Env API",
        rawBaseUrl: geminiBase ?? "https://generativelanguage.googleapis.com",
        apiKey: geminiKey,
        defaultModel: readAllowlistedEnv(sourceEnv, "GEMINI_MODEL"),
        targets: ["agy"],
        officialHosts: ["generativelanguage.googleapis.com"],
      }),
    );
  }

  // Reconcile against already-imported stations for this owner.
  const existingStations = listRelayStationIndexEntries(opts);
  for (const candidate of out) {
    const matched = existingStations.find(
      (station) => station.importSource?.candidateId === candidate.candidateId,
    );
    if (matched) {
      candidate.alreadyImportedStationId = matched.id;
      candidate.keyDriftedFromImported =
        candidate.keyFingerprint !== null &&
        matched.importSource?.keyFingerprint !== candidate.keyFingerprint;
    }
  }
  return out;
}

function toPublicDto(candidate: InternalCandidate): LocalCliCandidateDto {
  return {
    candidateId: candidate.candidateId,
    sourceType: candidate.sourceType,
    configOriginLabel: candidate.configOriginLabel,
    label: candidate.label,
    kind: candidate.kind,
    baseUrl: candidate.baseUrl,
    networkClass: candidate.networkClass,
    wireApi: candidate.wireApi,
    claudeAuthField: candidate.claudeAuthField,
    defaultModel: candidate.defaultModel,
    targets: candidate.targets,
    maskedKeyHint: candidate.maskedKeyHint,
    importable: candidate.importable,
    nonImportableReason: candidate.nonImportableReason,
    alreadyImportedStationId: candidate.alreadyImportedStationId,
    keyDriftedFromImported: candidate.keyDriftedFromImported,
  };
}

export function discoverLocalCliCandidates(opts: LocalCliDiscoveryOptions = {}): {
  candidates: LocalCliCandidateDto[];
} {
  return { candidates: scanCandidatesInternal(opts).map(toPublicDto) };
}

export function importLocalCliCandidate(
  candidateId: string,
  opts: LocalCliDiscoveryOptions = {},
): {
  station: RelayStationSummary;
  stations: RelayStationSummary[];
  agyRelay: AgyRelayStatus;
} {
  const cleanId = String(candidateId ?? "").trim();
  const candidates = scanCandidatesInternal(opts);
  const candidate = candidates.find((item) => item.candidateId === cleanId);
  if (!candidate) {
    throw new ProviderAccountError(404, "candidate_not_found", "Local CLI candidate not found");
  }
  if (!candidate.importable || !candidate.apiKey || !candidate.baseUrl || !candidate.keyFingerprint) {
    const code =
      candidate.nonImportableReason === "oauth_cli_only"
        ? "oauth_cli_only"
        : "candidate_not_importable";
    const msg =
      code === "oauth_cli_only"
        ? "OAuth CLI sessions cannot be imported as relay API keys"
        : "Local CLI candidate is not importable";
    throw new ProviderAccountError(400, code, msg);
  }
  if (candidate.alreadyImportedStationId) {
    throw new ProviderAccountError(
      409,
      "already_imported",
      "This local CLI configuration has already been imported",
    );
  }
  const now = opts.now ?? Date.now();
  return createRelayStation(
    {
      name: candidate.label,
      baseUrl: candidate.baseUrl,
      apiKey: candidate.apiKey,
      defaultModel: candidate.defaultModel,
      wireApi: candidate.wireApi,
      claudeAuthField: candidate.claudeAuthField,
      targets: candidate.targets,
      kind: candidate.kind,
      adapter: "generic",
      networkClass: candidate.networkClass ?? undefined,
      importSource: {
        sourceType: candidate.sourceType,
        originLabel: candidate.configOriginLabel,
        candidateId: candidate.candidateId,
        keyFingerprint: candidate.keyFingerprint,
        importedAt: now,
        lastSyncedAt: now,
      },
    },
    opts,
  );
}

export function resyncRelayStationFromCli(
  stationId: string,
  opts: LocalCliDiscoveryOptions = {},
): {
  station: RelayStationSummary;
  stations: RelayStationSummary[];
  agyRelay: AgyRelayStatus;
} {
  const existing = listRelayStationIndexEntries(opts).find((item) => item.id === stationId);
  if (!existing) {
    throw new ProviderAccountError(404, "station_not_found", `Relay station "${stationId}" not found`);
  }
  const importSource = existing.importSource;
  if (!importSource?.candidateId) {
    throw new ProviderAccountError(
      400,
      "not_cli_imported",
      "This station was not imported from a local CLI config",
    );
  }
  const candidate = scanCandidatesInternal(opts).find(
    (item) => item.candidateId === importSource.candidateId,
  );
  if (!candidate) {
    throw new ProviderAccountError(
      404,
      "candidate_not_found",
      "Matching local CLI configuration was not found",
    );
  }
  if (!candidate.importable || !candidate.apiKey || !candidate.baseUrl || !candidate.keyFingerprint) {
    const code =
      candidate.nonImportableReason === "oauth_cli_only"
        ? "oauth_cli_only"
        : "candidate_not_importable";
    throw new ProviderAccountError(400, code, "Local CLI candidate is no longer importable");
  }
  const now = opts.now ?? Date.now();
  return updateRelayStation(
    stationId,
    {
      baseUrl: candidate.baseUrl,
      apiKey: candidate.apiKey,
      defaultModel: candidate.defaultModel,
      networkClass: candidate.networkClass ?? undefined,
      importSource: {
        ...importSource,
        keyFingerprint: candidate.keyFingerprint,
        lastSyncedAt: now,
      },
    },
    opts,
  );
}
