import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  normalizeIsoTimestamp,
  normalizeProfileSpecifier,
  normalizeProfileUuid,
  normalizeTeamId,
  SEMVER_RE,
} from "./signing-identity.mjs";

export const LINEAGE_SCHEMA_VERSION = "sovrel-mobile-release-lineage-v1";
const MAX_BUILD_NUMBER = 2_100_000_000;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SOURCE_COMMIT_RE = /^[0-9a-f]{40}$/;
const CHANNEL_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const SAFE_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._+ -]{0,199}$/;
const DEFAULT_LINEAGE_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "release-lineage.json",
);

function nonNegativeInteger(value, label) {
  const raw = String(value ?? "");
  if (!/^(0|[1-9]\d*)$/.test(raw)) throw new Error(`${label} must be a non-negative integer`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed > MAX_BUILD_NUMBER) {
    throw new Error(`${label} is out of range`);
  }
  return parsed;
}

function normalizedCertificate(value, label) {
  if (value === null || value === undefined || value === "") return null;
  const normalized = String(value).replace(/[:\s]/g, "").toLowerCase();
  if (!SHA256_RE.test(normalized)) throw new Error(`${label} must be a SHA-256 digest`);
  return normalized;
}

function optionalIdentity(value, normalizer) {
  if (value === null || value === undefined || value === "") return null;
  return normalizer(value);
}

function validateLastDirectApk(raw, lastBuild, lastVersion) {
  if (raw === null || raw === undefined) return null;
  if (
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    typeof raw.fileName !== "string" ||
    !SAFE_FILENAME.test(raw.fileName) ||
    raw.fileName.includes("..") ||
    !SHA256_RE.test(String(raw.sha256 ?? "")) ||
    !SHA256_RE.test(String(raw.releaseId ?? ""))
  ) {
    throw new Error("lastDirectApk is invalid");
  }
  if (raw.fileName !== `Sovrel_${lastVersion}_${lastBuild}_direct.apk`) {
    throw new Error("lastDirectApk filename does not match lastReleasedVersion and build");
  }
  return {
    fileName: raw.fileName,
    sha256: raw.sha256,
    releaseId: raw.releaseId,
  };
}

export function validateLineageBaseline(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Release lineage ledger must be an object");
  }
  if (raw.schemaVersion !== LINEAGE_SCHEMA_VERSION) {
    throw new Error("Unsupported release lineage schemaVersion");
  }
  const lastBuild = nonNegativeInteger(raw.lastReleasedBuildNumber, "lastReleasedBuildNumber");
  const minimumCompatible = nonNegativeInteger(
    raw.minimumCompatibleBuildNumber ?? 0,
    "minimumCompatibleBuildNumber",
  );
  if (minimumCompatible > lastBuild) {
    throw new Error("minimumCompatibleBuildNumber cannot exceed lastReleasedBuildNumber");
  }
  const lastVersion =
    raw.lastReleasedVersion === null || raw.lastReleasedVersion === undefined
      ? null
      : String(raw.lastReleasedVersion);
  if (lastVersion !== null && !SEMVER_RE.test(lastVersion)) {
    throw new Error("lastReleasedVersion is not valid SemVer");
  }
  if ((lastBuild === 0) !== (lastVersion === null)) {
    throw new Error("lastReleasedVersion and lastReleasedBuildNumber must advance together");
  }

  const androidCertificate = normalizedCertificate(
    raw.androidUploadCertificateSha256,
    "androidUploadCertificateSha256",
  );
  const iosCertificate = normalizedCertificate(
    raw.iosDistributionCertificateSha256,
    "iosDistributionCertificateSha256",
  );
  const iosTeamId = optionalIdentity(raw.iosTeamId, normalizeTeamId);
  const iosProfileUuid = optionalIdentity(
    raw.iosProvisioningProfileUuid,
    normalizeProfileUuid,
  );
  const iosProfileSpecifier = optionalIdentity(
    raw.iosProvisioningProfileSpecifier,
    normalizeProfileSpecifier,
  );
  const iosProfileExpiresAt = optionalIdentity(
    raw.iosProvisioningProfileExpiresAt,
    normalizeIsoTimestamp,
  );
  const lastDirectApk = validateLastDirectApk(raw.lastDirectApk, lastBuild, lastVersion);

  const signingIdentity = [
    androidCertificate,
    iosCertificate,
    iosTeamId,
    iosProfileUuid,
    iosProfileSpecifier,
    iosProfileExpiresAt,
    lastDirectApk,
  ];
  if (lastBuild === 0 && signingIdentity.some((value) => value !== null)) {
    throw new Error(
      "Unreleased lineage must not contain release certificates, identity, or artifacts",
    );
  }
  if (lastBuild > 0 && (!androidCertificate || !iosCertificate)) {
    throw new Error("Released lineage requires Android and iOS certificate digests");
  }
  if (lastBuild > 0 && (!iosTeamId || !iosProfileUuid || !iosProfileSpecifier || !iosProfileExpiresAt)) {
    throw new Error("Released lineage requires iOS Team/profile identity");
  }
  if (lastBuild > 0 && !lastDirectApk) {
    throw new Error("Released lineage requires lastDirectApk for rollback");
  }

  return {
    schemaVersion: LINEAGE_SCHEMA_VERSION,
    lastReleasedVersion: lastVersion,
    lastReleasedBuildNumber: lastBuild,
    minimumCompatibleBuildNumber: minimumCompatible,
    androidUploadCertificateSha256: androidCertificate,
    iosDistributionCertificateSha256: iosCertificate,
    iosTeamId,
    iosProvisioningProfileUuid: iosProfileUuid,
    iosProvisioningProfileSpecifier: iosProfileSpecifier,
    iosProvisioningProfileExpiresAt: iosProfileExpiresAt,
    lastDirectApk,
  };
}

export function validateReleaseLineage(raw) {
  const baseline = validateLineageBaseline(raw);
  if (!Array.isArray(raw.releases)) throw new Error("Release lineage releases must be an array");
  let previous = 0;
  const releases = raw.releases.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("Invalid release lineage entry");
    }
    const build = nonNegativeInteger(entry.buildNumber, `releases[${index}].buildNumber`);
    if (build <= previous) {
      throw new Error("Release lineage build numbers must be strictly increasing");
    }
    previous = build;
    if (!SEMVER_RE.test(String(entry.version ?? ""))) {
      throw new Error(`releases[${index}].version is not valid SemVer`);
    }
    if (!CHANNEL_RE.test(String(entry.channel ?? ""))) {
      throw new Error(`releases[${index}].channel is invalid`);
    }
    if (!SOURCE_COMMIT_RE.test(String(entry.sourceCommit ?? "").toLowerCase())) {
      throw new Error(`releases[${index}].sourceCommit is invalid`);
    }
    if (!SHA256_RE.test(String(entry.releaseId ?? ""))) {
      throw new Error(`releases[${index}].releaseId is invalid`);
    }
    return {
      version: String(entry.version),
      buildNumber: build,
      channel: String(entry.channel),
      sourceCommit: String(entry.sourceCommit).toLowerCase(),
      releaseId: String(entry.releaseId),
    };
  });
  if (baseline.lastReleasedBuildNumber === 0 && releases.length !== 0) {
    throw new Error("Empty release lineage cannot contain releases");
  }
  if (
    baseline.lastReleasedBuildNumber > 0 &&
    releases.at(-1)?.buildNumber !== baseline.lastReleasedBuildNumber
  ) {
    throw new Error("Release lineage history must end at lastReleasedBuildNumber");
  }
  if (baseline.lastReleasedBuildNumber > 0) {
    const lastRelease = releases.at(-1);
    if (lastRelease.version !== baseline.lastReleasedVersion) {
      throw new Error("Release lineage history version must match lastReleasedVersion");
    }
    if (baseline.lastDirectApk.releaseId !== lastRelease.releaseId) {
      throw new Error("lastDirectApk releaseId must match the final lineage entry");
    }
  }
  return { ...baseline, releases };
}

export function loadReleaseLineage(filePath = DEFAULT_LINEAGE_PATH) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(path.resolve(filePath), "utf8"));
  } catch {
    throw new Error("Release lineage ledger is missing or invalid JSON");
  }
  return validateReleaseLineage(parsed);
}

export { DEFAULT_LINEAGE_PATH };
