import {
  canonicalJson,
  domainHash,
} from "./canonical.js";
import {
  MAX_GRANTS_PER_DEVICE,
  MOBILE_CAPABILITIES,
  type MobileCapability,
  type MobileGrant,
  type MobileGrantConstraints,
  type MobileResourceRef,
  type MobileResourceKind,
} from "./types.js";

type ConstraintKey = keyof MobileGrantConstraints;

export interface MobileCapabilityDefinition {
  allowedResourceKinds: readonly MobileResourceKind[];
  allowedConstraints: readonly ConstraintKey[];
  highRisk: boolean;
}

const ALL = ["gateway", "host", "project", "workspace", "conversation", "task", "model", "usage", "service", "terminal", "worktree", "settings"] as const;
const READ_ONLY = ["readOnly"] as const;

export const MOBILE_CAPABILITY_DEFINITIONS: Readonly<
  Record<MobileCapability, MobileCapabilityDefinition>
> = Object.freeze({
  "gateway.status.read": { allowedResourceKinds: ["gateway", "host"], allowedConstraints: READ_ONLY, highRisk: false },
  "hosts.read": { allowedResourceKinds: ["gateway", "host"], allowedConstraints: READ_ONLY, highRisk: false },
  "projects.read": { allowedResourceKinds: ["gateway", "project", "workspace"], allowedConstraints: READ_ONLY, highRisk: false },
  "sessions.read": { allowedResourceKinds: ["gateway", "host", "project", "workspace", "conversation"], allowedConstraints: READ_ONLY, highRisk: false },
  "transcripts.read": { allowedResourceKinds: ["gateway", "workspace", "conversation"], allowedConstraints: READ_ONLY, highRisk: false },
  "approvals.read": { allowedResourceKinds: ["gateway", "conversation", "task"], allowedConstraints: READ_ONLY, highRisk: false },
  "tasks.read": { allowedResourceKinds: ["gateway", "task"], allowedConstraints: READ_ONLY, highRisk: false },
  "models.read": { allowedResourceKinds: ["gateway", "model"], allowedConstraints: READ_ONLY, highRisk: false },
  "usage.read": { allowedResourceKinds: ["gateway", "usage"], allowedConstraints: READ_ONLY, highRisk: false },
  "templates.read": { allowedResourceKinds: ["gateway"], allowedConstraints: READ_ONLY, highRisk: false },
  "services.read": { allowedResourceKinds: ["gateway", "host", "service"], allowedConstraints: READ_ONLY, highRisk: false },
  "sessions.create": { allowedResourceKinds: ["gateway", "host", "workspace"], allowedConstraints: [], highRisk: false },
  "sessions.send": { allowedResourceKinds: ["conversation"], allowedConstraints: [], highRisk: false },
  "sessions.interrupt": { allowedResourceKinds: ["conversation"], allowedConstraints: [], highRisk: false },
  "approvals.decide": { allowedResourceKinds: ["conversation", "task"], allowedConstraints: [], highRisk: false },
  "user_input.respond": { allowedResourceKinds: ["conversation", "task"], allowedConstraints: [], highRisk: false },
  "tasks.cancel": { allowedResourceKinds: ["task"], allowedConstraints: [], highRisk: false },
  "models.chat": { allowedResourceKinds: ["gateway", "model", "conversation"], allowedConstraints: [], highRisk: false },
  "files.upload": { allowedResourceKinds: ["workspace", "conversation"], allowedConstraints: ["maxAttachmentBytes"], highRisk: false },
  "attachments.read": { allowedResourceKinds: ["workspace", "conversation"], allowedConstraints: ["maxAttachmentBytes"], highRisk: false },
  "services.open": { allowedResourceKinds: ["service"], allowedConstraints: [], highRisk: false },
  "files.write": { allowedResourceKinds: ["workspace"], allowedConstraints: ["readOnly", "noShell"], highRisk: true },
  "terminal.attach": { allowedResourceKinds: ["terminal"], allowedConstraints: ["readOnly", "noShell"], highRisk: true },
  "worktrees.manage": { allowedResourceKinds: ["worktree"], allowedConstraints: ["readOnly", "noShell"], highRisk: true },
  "settings.write": { allowedResourceKinds: ["settings"], allowedConstraints: ["readOnly"], highRisk: true },
});

const RESOURCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,239}$/;
const MAX_ATTACHMENT_BYTES = 256 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reservedResourceId(id: string): boolean {
  const lower = id.toLowerCase();
  return lower === "*" || lower === "all" || lower === "global";
}

export function isMobileCapability(value: unknown): value is MobileCapability {
  return typeof value === "string" && (MOBILE_CAPABILITIES as readonly string[]).includes(value);
}

export function normalizeMobileResource(input: unknown): MobileResourceRef | null {
  if (!isRecord(input)) return null;
  if (Object.keys(input).some((key) => key !== "kind" && key !== "id")) return null;
  if (
    typeof input.kind !== "string" ||
    !(ALL as readonly string[]).includes(input.kind) ||
    typeof input.id !== "string" ||
    !RESOURCE_ID_PATTERN.test(input.id) ||
    reservedResourceId(input.id)
  ) {
    return null;
  }
  return { kind: input.kind as MobileResourceKind, id: input.id };
}

export function normalizeGrantConstraints(
  capability: MobileCapability,
  input: unknown,
): MobileGrantConstraints | null {
  const raw = input === undefined ? {} : input;
  if (!isRecord(raw)) return null;
  const definition = MOBILE_CAPABILITY_DEFINITIONS[capability];
  const allowed = new Set<ConstraintKey>(["expiresAt", ...definition.allowedConstraints]);
  if (Object.keys(raw).some((key) => !allowed.has(key as ConstraintKey))) return null;

  const normalized: MobileGrantConstraints = {};
  if (raw.expiresAt !== undefined) {
    if (
      typeof raw.expiresAt !== "number" ||
      !Number.isSafeInteger(raw.expiresAt) ||
      raw.expiresAt <= 0
    ) {
      return null;
    }
    normalized.expiresAt = raw.expiresAt;
  }
  if (raw.maxAttachmentBytes !== undefined) {
    if (
      typeof raw.maxAttachmentBytes !== "number" ||
      !Number.isSafeInteger(raw.maxAttachmentBytes) ||
      raw.maxAttachmentBytes < 1 ||
      raw.maxAttachmentBytes > MAX_ATTACHMENT_BYTES
    ) {
      return null;
    }
    normalized.maxAttachmentBytes = raw.maxAttachmentBytes;
  }
  if (raw.readOnly !== undefined) {
    if (raw.readOnly !== true) return null;
    normalized.readOnly = true;
  }
  if (raw.noShell !== undefined) {
    if (raw.noShell !== true) return null;
    normalized.noShell = true;
  }
  return normalized;
}

export function normalizeMobileGrant(input: unknown): MobileGrant | null {
  if (!isRecord(input)) return null;
  if (Object.keys(input).some((key) => !["capability", "resource", "constraints"].includes(key))) {
    return null;
  }
  if (!isMobileCapability(input.capability)) return null;
  const resource = normalizeMobileResource(input.resource);
  const definition = MOBILE_CAPABILITY_DEFINITIONS[input.capability];
  if (!resource || !definition.allowedResourceKinds.includes(resource.kind)) return null;
  const constraints = normalizeGrantConstraints(input.capability, input.constraints);
  if (!constraints) return null;
  return {
    capability: input.capability,
    resource,
    constraints,
  };
}

function grantSortKey(grant: MobileGrant): string {
  return canonicalJson(grant);
}

function compareCanonicalKeys(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function normalizeMobileGrants(
  input: unknown,
  options: { allowEmpty?: boolean } = {},
): MobileGrant[] | null {
  if (!Array.isArray(input) || input.length === 0 && !options.allowEmpty) return null;
  if (input.length > MAX_GRANTS_PER_DEVICE) return null;
  const byKey = new Map<string, MobileGrant>();
  for (const raw of input) {
    const grant = normalizeMobileGrant(raw);
    if (!grant) return null;
    byKey.set(grantSortKey(grant), grant);
  }
  return [...byKey.values()].sort((left, right) =>
    compareCanonicalKeys(grantSortKey(left), grantSortKey(right)));
}

export function canonicalMobileGrantsJson(grants: readonly MobileGrant[]): string {
  const sorted = [...grants].sort((left, right) =>
    compareCanonicalKeys(grantSortKey(left), grantSortKey(right)));
  return canonicalJson(sorted);
}

export function mobileGrantSetDigest(grants: readonly MobileGrant[]): string {
  return domainHash(
    "ai-agent-workspace/mobile-grants-digest/v1\0",
    canonicalMobileGrantsJson(grants),
  );
}

export function isMobileGrantSubset(
  approved: readonly MobileGrant[],
  requested: readonly MobileGrant[],
): boolean {
  const requestedKeys = new Set(requested.map(grantSortKey));
  return approved.every((grant) => requestedKeys.has(grantSortKey(grant)));
}

export function grantAllowsAt(
  grant: MobileGrant,
  capability: MobileCapability,
  resource: MobileResourceRef,
  now: number,
): boolean {
  return (
    grant.capability === capability &&
    grant.resource.kind === resource.kind &&
    grant.resource.id === resource.id &&
    (grant.constraints.expiresAt === undefined || grant.constraints.expiresAt > now)
  );
}
