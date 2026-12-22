import { createHash } from "node:crypto";
import fs from "node:fs";

import { CHANNEL_RE, MAX_BUILD_NUMBER, SEMVER_RE } from "./release-metadata.mjs";
import { validateLineageBaseline } from "./release-lineage.mjs";
import { assertTimestampAfter } from "./signing-identity.mjs";
import { buildSigningMetadata } from "./write-signing-metadata.mjs";

export const MANIFEST_SCHEMA_VERSION = "sovrel-mobile-release-v2";
export const SHA256_RE = /^[0-9a-f]{64}$/;
const SOURCE_COMMIT_RE = /^[0-9a-f]{7,40}$/i;
const SAFE_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._+ -]{0,199}$/;
const PLATFORMS = new Set(["android", "ios"]);

export const MANIFEST_KEYS = [
  "schemaVersion",
  "releaseId",
  "product",
  "appVersion",
  "buildNumber",
  "previousBuildNumber",
  "channel",
  "sourceCommit",
  "generatedAt",
  "dryRun",
  "candidateStatus",
  "lineageBaseline",
  "platforms",
  "signingLineage",
  "externalGates",
  "artifacts",
  "rollback",
];
export const ARTIFACT_KEYS = [
  "fileName",
  "platform",
  "format",
  "distributionChannel",
  "signatureStatus",
  "certificateSha256",
  "applicationId",
  "versionName",
  "versionCode",
  "teamId",
  "provisioningProfileUuid",
  "provisioningProfileSpecifier",
  "provisioningProfileExpiresAt",
  "sizeBytes",
  "sha256",
];
export const LINEAGE_BASELINE_KEYS = [
  "schemaVersion",
  "lastReleasedVersion",
  "lastReleasedBuildNumber",
  "minimumCompatibleBuildNumber",
  "androidUploadCertificateSha256",
  "iosDistributionCertificateSha256",
  "iosTeamId",
  "iosProvisioningProfileUuid",
  "iosProvisioningProfileSpecifier",
  "iosProvisioningProfileExpiresAt",
  "lastDirectApk",
];

export const ARTIFACT_SPECS = [
  {
    platform: "android",
    format: "apk",
    distributionChannel: "direct",
    suffix: "direct.apk",
    allowedStatuses: new Set(["verified", "unsigned-dry-run"]),
  },
  {
    platform: "android",
    format: "aab",
    distributionChannel: "google-play-upload",
    suffix: "play.aab",
    allowedStatuses: new Set(["verified", "unsigned-dry-run"]),
  },
  {
    platform: "ios",
    format: "ipa",
    distributionChannel: "app-store-connect",
    suffix: "app-store.ipa",
    allowedStatuses: new Set(["verified"]),
  },
  {
    platform: "ios",
    format: "simulator-zip",
    distributionChannel: "simulator",
    suffix: "ios-simulator.zip",
    allowedStatuses: new Set(["unsigned-simulator"]),
  },
];

export function classifyMobileArtifact(fileName) {
  if (typeof fileName !== "string" || !SAFE_FILENAME.test(fileName) || fileName.includes("..")) {
    throw new Error(`Unsafe artifact filename: ${fileName}`);
  }
  const lower = fileName.toLowerCase();
  const spec = ARTIFACT_SPECS.find((entry) => lower.endsWith(`_${entry.suffix}`));
  return spec
    ? {
        fileName,
        platform: spec.platform,
        format: spec.format,
        distributionChannel: spec.distributionChannel,
      }
    : null;
}

export function expectedArtifactName(spec, version, buildNumber) {
  return `Sovrel_${version}_${buildNumber}_${spec.suffix}`;
}

export function sha256File(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

export function validateVersion(version) {
  if (!SEMVER_RE.test(String(version ?? ""))) throw new Error("Manifest version is not valid SemVer");
  return String(version);
}

export function validateBuildNumber(value, label, allowZero = false) {
  const raw = String(value ?? "").trim();
  const pattern = allowZero ? /^(0|[1-9]\d*)$/ : /^[1-9]\d*$/;
  if (!pattern.test(raw)) throw new Error(`${label} must be a decimal integer`);
  const parsed = Number(raw);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < (allowZero ? 0 : 1) ||
    parsed > MAX_BUILD_NUMBER
  ) {
    throw new Error(`${label} is out of range`);
  }
  return parsed;
}

export function validateChannel(channel) {
  const normalized = String(channel ?? "");
  if (!CHANNEL_RE.test(normalized)) throw new Error("Manifest channel is invalid");
  return normalized;
}

export function validateSourceCommit(commit) {
  const normalized = String(commit ?? "").trim().toLowerCase();
  if (!SOURCE_COMMIT_RE.test(normalized)) throw new Error("Manifest source commit is invalid");
  return normalized;
}

export function validatePlatforms(platforms) {
  if (!Array.isArray(platforms) || platforms.length === 0) {
    throw new Error("At least one release platform is required");
  }
  const normalized = [...new Set(platforms.map((platform) => String(platform)))].sort();
  if (normalized.some((platform) => !PLATFORMS.has(platform))) {
    throw new Error("Unsupported release platform");
  }
  return normalized;
}

function specFor({ platform, format, distributionChannel }) {
  const spec = ARTIFACT_SPECS.find(
    (entry) =>
      entry.platform === platform &&
      entry.format === format &&
      entry.distributionChannel === distributionChannel,
  );
  if (!spec) throw new Error(`Unsupported artifact specification: ${platform}/${format}`);
  return spec;
}

export function expectedSpecs({ dryRun, platforms }) {
  const specs = [
    specFor({ platform: "android", format: "apk", distributionChannel: "direct" }),
    specFor({ platform: "android", format: "aab", distributionChannel: "google-play-upload" }),
  ];
  if (dryRun) {
    if (platforms.includes("ios")) {
      specs.push(
        specFor({ platform: "ios", format: "simulator-zip", distributionChannel: "simulator" }),
      );
    }
    return specs;
  }
  if (!platforms.includes("android") || !platforms.includes("ios")) {
    throw new Error("A signed release manifest requires both Android and iOS artifacts");
  }
  specs.push(specFor({ platform: "ios", format: "ipa", distributionChannel: "app-store-connect" }));
  return specs;
}

export function validateMetadataRecord(raw, label) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${label} must contain a signing metadata object`);
  }
  const normalized = buildSigningMetadata(raw);
  const rawKeys = Object.keys(raw).sort();
  const normalizedKeys = Object.keys(normalized).sort();
  if (JSON.stringify(rawKeys) !== JSON.stringify(normalizedKeys)) {
    throw new Error(`${label} contains unexpected or missing fields`);
  }
  return normalized;
}

export function assertExactKeys(value, expectedKeys, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  const actualKeys = Object.keys(value).sort();
  const wantedKeys = [...expectedKeys].sort();
  if (JSON.stringify(actualKeys) !== JSON.stringify(wantedKeys)) {
    throw new Error(`${label} contains unexpected or missing fields`);
  }
}

export function validateArtifactBinding(metadata, { versionName, versionCode, applicationIds }) {
  if (metadata.versionName !== versionName) {
    throw new Error(`Embedded versionName ${metadata.versionName} does not match ${versionName}`);
  }
  if (metadata.versionCode !== versionCode) {
    throw new Error(`Embedded versionCode ${metadata.versionCode} does not match ${versionCode}`);
  }
  if (
    applicationIds &&
    applicationIds[metadata.platform] &&
    metadata.applicationId !== applicationIds[metadata.platform]
  ) {
    throw new Error(
      `Embedded applicationId ${metadata.applicationId} does not match ${applicationIds[metadata.platform]}`,
    );
  }
}

export function computeReleaseId({ appVersion, buildNumber, channel, sourceCommit, dryRun, artifacts }) {
  const seed = JSON.stringify({
    appVersion,
    buildNumber,
    channel,
    sourceCommit,
    dryRun,
    artifacts: artifacts.map((artifact) => ({
      fileName: artifact.fileName,
      platform: artifact.platform,
      format: artifact.format,
      distributionChannel: artifact.distributionChannel,
      signatureStatus: artifact.signatureStatus,
      certificateSha256: artifact.certificateSha256,
      applicationId: artifact.applicationId,
      versionName: artifact.versionName,
      versionCode: artifact.versionCode,
      teamId: artifact.teamId,
      provisioningProfileUuid: artifact.provisioningProfileUuid,
      provisioningProfileSpecifier: artifact.provisioningProfileSpecifier,
      provisioningProfileExpiresAt: artifact.provisioningProfileExpiresAt,
      sizeBytes: artifact.sizeBytes,
      sha256: artifact.sha256,
    })),
  });
  return createHash("sha256").update(seed).digest("hex");
}

function uniqueIosValue(artifacts, field) {
  const values = [...new Set(artifacts.map((entry) => entry[field]))];
  if (values.length !== 1 || !values[0]) {
    throw new Error(`Verified iOS IPA requires exactly one ${field}`);
  }
  return values[0];
}

export function lineageFromArtifacts(artifacts, dryRun) {
  const android = artifacts.filter((entry) => entry.platform === "android");
  const ios = artifacts.filter((entry) => entry.platform === "ios");
  if (dryRun) {
    return {
      android: {
        status: "unsigned",
        uploadCertificateSha256: null,
        distributionChannel: "direct",
      },
      ios: {
        status: ios.length ? "unsigned-simulator" : "not-built",
        distributionCertificateSha256: null,
        distributionChannel: ios.length ? "simulator" : null,
        teamId: null,
        provisioningProfileUuid: null,
        provisioningProfileSpecifier: null,
        provisioningProfileExpiresAt: null,
      },
    };
  }
  const androidCertificates = [
    ...new Set(android.map((entry) => entry.certificateSha256).filter(Boolean)),
  ];
  if (androidCertificates.length !== 1) {
    throw new Error("Verified APK and AAB must share one upload certificate");
  }
  const iosCertificates = [...new Set(ios.map((entry) => entry.certificateSha256).filter(Boolean))];
  if (iosCertificates.length !== 1) {
    throw new Error("Verified IPA must declare exactly one distribution certificate");
  }
  return {
    android: {
      status: "verified",
      uploadCertificateSha256: androidCertificates[0],
      distributionChannel: "direct-and-google-play-upload",
    },
    ios: {
      status: "verified",
      distributionCertificateSha256: iosCertificates[0],
      distributionChannel: "app-store-connect",
      teamId: uniqueIosValue(ios, "teamId"),
      provisioningProfileUuid: uniqueIosValue(ios, "provisioningProfileUuid"),
      provisioningProfileSpecifier: uniqueIosValue(ios, "provisioningProfileSpecifier"),
      provisioningProfileExpiresAt: uniqueIosValue(ios, "provisioningProfileExpiresAt"),
    },
  };
}

export function validateIosSigningContinuity({
  dryRun,
  signingLineage,
  lineageBaseline,
  generatedAt,
}) {
  const baseline = validateLineageBaseline(lineageBaseline);
  if (dryRun) return baseline;
  assertTimestampAfter(
    signingLineage?.ios?.provisioningProfileExpiresAt,
    generatedAt,
    "iOS provisioning profile",
  );
  if (baseline.lastReleasedBuildNumber > 0) {
    const ios = signingLineage.ios;
    if (ios.teamId !== baseline.iosTeamId) {
      throw new Error("iOS Team ID does not match durable signing lineage");
    }
    if (ios.provisioningProfileUuid !== baseline.iosProvisioningProfileUuid) {
      throw new Error("iOS provisioning profile UUID does not match durable signing lineage");
    }
    if (ios.provisioningProfileSpecifier !== baseline.iosProvisioningProfileSpecifier) {
      throw new Error("iOS provisioning profile specifier does not match durable signing lineage");
    }
    if (
      Date.parse(ios.provisioningProfileExpiresAt) <
      Date.parse(baseline.iosProvisioningProfileExpiresAt)
    ) {
      throw new Error("iOS provisioning profile expiration cannot move backward");
    }
  }
  return baseline;
}
