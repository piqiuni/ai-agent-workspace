export const MAX_VERSION_CODE = 2_100_000_000;
export const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const APPLICATION_ID_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_-]+)+$/;
const TEAM_ID_RE = /^[A-Z0-9]{10}$/;
const PROFILE_UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const PROFILE_SPECIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,127}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export function normalizeApplicationId(raw) {
  const value = String(raw ?? "").trim();
  if (value.length > 255 || !APPLICATION_ID_RE.test(value)) {
    throw new Error("applicationId must be a valid Android package or iOS bundle identifier");
  }
  return value;
}

export function normalizeVersionName(raw) {
  const value = String(raw ?? "").trim();
  if (!SEMVER_RE.test(value)) throw new Error("versionName must be valid SemVer");
  return value;
}

export function normalizeVersionCode(raw) {
  const value = String(raw ?? "").trim();
  if (!/^[1-9]\d*$/.test(value)) throw new Error("versionCode must be a positive integer");
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > MAX_VERSION_CODE) {
    throw new Error(`versionCode must be between 1 and ${MAX_VERSION_CODE}`);
  }
  return parsed;
}

export function normalizeTeamId(raw) {
  const value = String(raw ?? "").trim();
  if (!TEAM_ID_RE.test(value)) throw new Error("teamId must be a 10-character Apple Team ID");
  return value;
}

export function normalizeProfileUuid(raw) {
  const value = String(raw ?? "").trim();
  if (!PROFILE_UUID_RE.test(value)) {
    throw new Error("provisioningProfileUuid must be a UUID");
  }
  return value.toUpperCase();
}

export function normalizeProfileSpecifier(raw) {
  const value = String(raw ?? "").trim();
  if (!PROFILE_SPECIFIER_RE.test(value) || value.includes("..")) {
    throw new Error("provisioningProfileSpecifier is invalid");
  }
  return value;
}

export function normalizeIsoTimestamp(raw) {
  const value = String(raw ?? "").trim();
  if (!ISO_UTC_RE.test(value)) {
    throw new Error("provisioningProfileExpiresAt must be an ISO-8601 UTC timestamp");
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new Error("provisioningProfileExpiresAt must be a valid timestamp");
  }
  return date.toISOString();
}

export function assertTimestampAfter(value, reference, label) {
  const timestamp = normalizeIsoTimestamp(value);
  const referenceDate = reference instanceof Date ? reference : new Date(reference);
  if (!Number.isFinite(referenceDate.getTime())) {
    throw new Error(`${label} reference date is invalid`);
  }
  if (Date.parse(timestamp) <= referenceDate.getTime()) {
    throw new Error(`${label} is expired at ${referenceDate.toISOString()}`);
  }
  return timestamp;
}
