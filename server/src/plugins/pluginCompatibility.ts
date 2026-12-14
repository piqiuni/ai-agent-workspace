import type {
  PluginCompatibilityResult,
  PluginContractId,
  PluginManifestSummary,
  PluginTextSanitizer,
  PluginValidationIssue,
  PluginVersionRequirements,
} from "./types.js";

export const PLUGIN_HOST_API_VERSION = "1.0.0";
export const PLUGIN_CONTRACT_VERSIONS: Readonly<Record<PluginContractId, number>> = {
  "project-management": 2,
  "plugin-contributions": 3,
};

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const CONTRACT_ID_SET = new Set<string>(Object.keys(PLUGIN_CONTRACT_VERSIONS));
const REQUIRES_KEYS = new Set<string>(["minHostApiVersion", "contracts"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function addIssue(
  issues: PluginValidationIssue[],
  path: string,
  code: PluginValidationIssue["code"],
  message: string,
): void {
  issues.push({ path, code, message });
}

function safeLabel(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "_").slice(0, 80);
}

function parseSemver(value: unknown): string | null {
  return typeof value === "string" && value.length <= 32 && SEMVER_RE.test(value) ? value : null;
}

function semverCore(value: string): [number, number, number] {
  const match = SEMVER_RE.exec(value);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : [0, 0, 0];
}

function compareSemver(left: string, right: string): number {
  const a = semverCore(left);
  const b = semverCore(right);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  }
  return 0;
}

export interface PluginCompatibilityContext {
  hostApiVersion?: string;
  contractVersions?: Partial<Record<PluginContractId, number>>;
}

export function parseVersionRequirements(
  raw: unknown,
  sanitizer: PluginTextSanitizer,
  issues: PluginValidationIssue[],
): PluginVersionRequirements | null {
  if (!isPlainRecord(raw)) {
    addIssue(issues, "requires", "invalid_requires", "requires must be an object");
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (!REQUIRES_KEYS.has(key)) {
      addIssue(
        issues,
        `requires.${safeLabel(key)}`,
        "unknown_field",
        `Unknown field "${safeLabel(key)}"`,
      );
    }
  }

  const minHostApiVersion = parseSemver(raw.minHostApiVersion);
  if (!minHostApiVersion) {
    addIssue(
      issues,
      "requires.minHostApiVersion",
      "host_version_incompatible",
      "minHostApiVersion must be a semver string (<= 32 chars)",
    );
  }

  const contracts: Partial<Record<PluginContractId, number>> = {};
  if (!isPlainRecord(raw.contracts)) {
    addIssue(issues, "requires.contracts", "unknown_contract", "contracts must be an object");
  } else {
    for (const [id, version] of Object.entries(raw.contracts)) {
      if (!CONTRACT_ID_SET.has(id)) {
        addIssue(
          issues,
          `requires.contracts.${safeLabel(id)}`,
          "unknown_contract",
          `Unknown contract "${safeLabel(id)}"`,
        );
        continue;
      }
      if (!Number.isInteger(version) || Number(version) < 1) {
        addIssue(
          issues,
          `requires.contracts.${id}`,
          "contract_version_incompatible",
          `Contract "${id}" version must be a positive integer`,
        );
        continue;
      }
      contracts[id as PluginContractId] = Number(version);
    }
  }

  if (!minHostApiVersion) return null;
  return {
    minHostApiVersion: sanitizer.redact(minHostApiVersion),
    contracts,
  };
}

export function negotiateVersionRequirements(
  requirements: PluginVersionRequirements | null,
  context: PluginCompatibilityContext = {},
): PluginCompatibilityResult {
  const hostApiVersion = context.hostApiVersion ?? PLUGIN_HOST_API_VERSION;
  const supportedContracts = context.contractVersions ?? PLUGIN_CONTRACT_VERSIONS;
  const checkedContracts: Partial<Record<PluginContractId, number>> = {};
  const issues: PluginValidationIssue[] = [];

  if (!requirements) {
    return { compatible: true, hostApiVersion, checkedContracts, issues };
  }

  const minHost = parseSemver(requirements.minHostApiVersion);
  const currentHost = parseSemver(hostApiVersion);
  if (!currentHost || !minHost || compareSemver(currentHost, minHost) < 0) {
    addIssue(
      issues,
      "requires.minHostApiVersion",
      "host_version_incompatible",
      `Plugin requires host API ${requirements.minHostApiVersion} or newer; host provides ${hostApiVersion}`,
    );
  }

  for (const [id, requiredVersion] of Object.entries(requirements.contracts)) {
    const contractId = id as PluginContractId;
    const supportedVersion = supportedContracts[contractId];
    if (supportedVersion === undefined) {
      addIssue(
        issues,
        `requires.contracts.${contractId}`,
        "unknown_contract",
        `Host does not provide contract "${contractId}"`,
      );
      continue;
    }
    checkedContracts[contractId] = supportedVersion;
    if (requiredVersion !== supportedVersion) {
      addIssue(
        issues,
        `requires.contracts.${contractId}`,
        "contract_version_incompatible",
        `Plugin requires contract "${contractId}" v${requiredVersion}; host provides v${supportedVersion}`,
      );
    }
  }

  return { compatible: issues.length === 0, hostApiVersion, checkedContracts, issues };
}

export function negotiatePluginCompatibility(
  plugin: PluginManifestSummary,
  context: PluginCompatibilityContext = {},
): PluginCompatibilityResult {
  if (plugin.schemaVersion !== "sovrel-plugin-v3" || plugin.requires === null) {
    return {
      compatible: true,
      hostApiVersion: context.hostApiVersion ?? PLUGIN_HOST_API_VERSION,
      checkedContracts: {},
      issues: [],
    };
  }
  return negotiateVersionRequirements(plugin.requires, context);
}
