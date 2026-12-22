import fs from "node:fs";
import path from "node:path";

import {
  ARTIFACT_KEYS,
  LINEAGE_BASELINE_KEYS,
  MANIFEST_KEYS,
  MANIFEST_SCHEMA_VERSION,
  SHA256_RE,
  assertExactKeys,
  computeReleaseId,
  expectedArtifactName,
  expectedSpecs,
  lineageFromArtifacts,
  sha256File,
  validateBuildNumber,
  validateChannel,
  validateIosSigningContinuity,
  validatePlatforms,
  validateSourceCommit,
  validateVersion,
} from "./release-manifest-schema.mjs";
import { validateLineageBaseline } from "./release-lineage.mjs";
import { ROLLBACK_PLAN_SCHEMA_VERSION } from "./release-records.mjs";
import {
  buildSigningMetadata,
  normalizeCertificateSha256,
} from "./write-signing-metadata.mjs";

export function validateMobileManifest(manifest, options = {}) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("Manifest must be an object");
  }
  if (manifest.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    throw new Error("Unsupported mobile manifest schemaVersion");
  }
  assertExactKeys(manifest, MANIFEST_KEYS, "Manifest");
  const version = validateVersion(manifest.appVersion);
  const buildNumber = validateBuildNumber(manifest.buildNumber, "buildNumber");
  const previous = validateBuildNumber(manifest.previousBuildNumber, "previousBuildNumber", true);
  if (previous >= buildNumber) throw new Error("Manifest build lineage is not increasing");
  assertExactKeys(manifest.lineageBaseline, LINEAGE_BASELINE_KEYS, "Manifest lineageBaseline");
  const baseline = validateLineageBaseline(manifest.lineageBaseline);
  if (baseline.lastReleasedBuildNumber !== previous) {
    throw new Error("Manifest lineage baseline does not match previousBuildNumber");
  }
  validateChannel(manifest.channel);
  validateSourceCommit(manifest.sourceCommit);
  if (!SHA256_RE.test(String(manifest.releaseId ?? ""))) throw new Error("Invalid releaseId");
  if (typeof manifest.dryRun !== "boolean") throw new Error("Manifest dryRun must be boolean");
  if (!Number.isFinite(new Date(manifest.generatedAt).getTime())) {
    throw new Error("Manifest generatedAt is invalid");
  }
  const expectedCandidateStatus = manifest.dryRun
    ? "unsigned-test-candidate"
    : "signed-release-candidate";
  if (manifest.candidateStatus !== expectedCandidateStatus) {
    throw new Error("Manifest candidateStatus does not match dryRun");
  }
  if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length === 0) {
    throw new Error("Manifest has no artifacts");
  }
  if (options.requireRelease && manifest.dryRun) {
    throw new Error("Dry-run manifest cannot be used for store upload");
  }
  if (!manifest.dryRun && (options.requireRelease ?? true)) {
    if (!manifest.platforms?.includes("android") || !manifest.platforms?.includes("ios")) {
      throw new Error("Signed release manifest must contain both platforms");
    }
  }

  const expected = new Map();
  for (const spec of expectedSpecs({
    dryRun: manifest.dryRun,
    platforms: validatePlatforms(manifest.platforms),
  })) {
    expected.set(expectedArtifactName(spec, version, buildNumber), spec);
  }
  if (manifest.artifacts.length !== expected.size) {
    throw new Error("Manifest artifact count does not match release mode");
  }
  const seen = new Set();
  for (const artifact of manifest.artifacts) {
    if (!artifact || typeof artifact !== "object" || seen.has(artifact.fileName)) {
      throw new Error("Manifest contains an invalid or duplicate artifact");
    }
    assertExactKeys(artifact, ARTIFACT_KEYS, `Manifest artifact ${artifact.fileName ?? "unknown"}`);
    seen.add(artifact.fileName);
    const spec = expected.get(artifact.fileName);
    if (!spec) throw new Error(`Unexpected manifest artifact: ${artifact.fileName}`);
    const normalized = buildSigningMetadata(artifact);
    for (const [key, value] of Object.entries(normalized)) {
      if (artifact[key] !== value) {
        throw new Error(`Manifest artifact metadata is not canonical: ${artifact.fileName}`);
      }
    }
    if (
      normalized.platform !== spec.platform ||
      normalized.format !== spec.format ||
      normalized.distributionChannel !== spec.distributionChannel ||
      !spec.allowedStatuses.has(normalized.signatureStatus)
    ) {
      throw new Error(`Manifest artifact metadata is inconsistent: ${artifact.fileName}`);
    }
    if (artifact.versionName !== version || artifact.versionCode !== buildNumber) {
      throw new Error(`Manifest artifact version does not match release metadata: ${artifact.fileName}`);
    }
    if (!SHA256_RE.test(String(artifact.sha256 ?? ""))) {
      throw new Error(`Manifest artifact hash is invalid: ${artifact.fileName}`);
    }
    if (!Number.isSafeInteger(artifact.sizeBytes) || artifact.sizeBytes < 0) {
      throw new Error(`Manifest artifact size is invalid: ${artifact.fileName}`);
    }
  }
  const expectedLineage = lineageFromArtifacts(manifest.artifacts, manifest.dryRun);
  if (JSON.stringify(expectedLineage) !== JSON.stringify(manifest.signingLineage)) {
    throw new Error("Manifest signingLineage does not match its artifact certificates");
  }
  validateIosSigningContinuity({
    dryRun: manifest.dryRun,
    signingLineage: manifest.signingLineage,
    lineageBaseline: baseline,
    generatedAt: manifest.generatedAt,
  });
  const expectedReleaseId = computeReleaseId({
    appVersion: version,
    buildNumber,
    channel: manifest.channel,
    sourceCommit: manifest.sourceCommit,
    dryRun: manifest.dryRun,
    artifacts: manifest.artifacts,
  });
  if (manifest.releaseId !== expectedReleaseId) {
    throw new Error("Manifest releaseId does not match its artifact metadata");
  }
  const directApk = manifest.artifacts.find(
    (artifact) => artifact.platform === "android" && artifact.format === "apk",
  );
  if (
    manifest.rollback?.schemaVersion !== ROLLBACK_PLAN_SCHEMA_VERSION ||
    manifest.rollback.currentBuildNumber !== buildNumber ||
    manifest.rollback.previousBuildNumber !== previous ||
    manifest.rollback.minimumCompatibleBuildNumber !== baseline.minimumCompatibleBuildNumber ||
    manifest.rollback.policy?.minimumReplacementBuildNumber !== buildNumber + 1 ||
    manifest.rollback.policy?.forwardOnlyVersioning !== true ||
    manifest.rollback.archive?.workflowArtifactRetentionDays !== 90 ||
    JSON.stringify(manifest.rollback.archive?.lastKnownGoodDirectApk) !==
      JSON.stringify(baseline.lastDirectApk) ||
    JSON.stringify(manifest.rollback.archive?.currentDirectApk) !==
      JSON.stringify({ fileName: directApk.fileName, sha256: directApk.sha256 })
  ) {
    throw new Error("Manifest rollback metadata is inconsistent");
  }
  if (!Array.isArray(manifest.externalGates)) {
    throw new Error("Manifest externalGates must be an array");
  }
  return manifest;
}

export function assertReleaseManifestForUpload(
  manifest,
  {
    platform,
    format,
    distributionChannel,
    expectedCertificateSha256,
    expectedSourceCommit,
    expectedAppVersion,
    expectedBuildNumber,
    expectedLineage,
    expectedApplicationIds,
  },
) {
  validateMobileManifest(manifest, { requireRelease: true });
  if (expectedLineage) {
    const expectedBaseline = validateLineageBaseline(expectedLineage);
    if (JSON.stringify(manifest.lineageBaseline) !== JSON.stringify(expectedBaseline)) {
      throw new Error("Manifest lineageBaseline does not match the checked-in release lineage");
    }
  }
  if (expectedApplicationIds) {
    for (const artifact of manifest.artifacts) {
      const expectedId = expectedApplicationIds[artifact.platform];
      if (expectedId && artifact.applicationId !== expectedId) {
        throw new Error(
          `Manifest applicationId ${artifact.applicationId} does not match app config ${expectedId}`,
        );
      }
    }
  }
  if (!/^[0-9a-f]{40}$/i.test(String(expectedSourceCommit ?? ""))) {
    throw new Error("Expected source commit must be a 40-character commit ID");
  }
  if (manifest.sourceCommit !== String(expectedSourceCommit).toLowerCase()) {
    throw new Error("Manifest source commit does not match the expected workflow commit");
  }
  if (!expectedAppVersion || manifest.appVersion !== String(expectedAppVersion)) {
    throw new Error("Manifest app version does not match the expected release version");
  }
  const normalizedExpectedBuild = validateBuildNumber(expectedBuildNumber, "expectedBuildNumber");
  if (manifest.buildNumber !== normalizedExpectedBuild) {
    throw new Error("Manifest build number does not match the expected release build");
  }
  const entries = manifest.artifacts.filter(
    (artifact) =>
      artifact.platform === platform &&
      artifact.format === format &&
      artifact.distributionChannel === distributionChannel,
  );
  if (entries.length !== 1) throw new Error("Expected exactly one matching manifest artifact");
  const entry = entries[0];
  if (entry.signatureStatus !== "verified") {
    throw new Error("Manifest artifact is not signature-verified");
  }
  const expectedCertificate = normalizeCertificateSha256(expectedCertificateSha256);
  if (entry.certificateSha256 !== expectedCertificate) {
    throw new Error("Manifest certificate lineage does not match the expected certificate");
  }
  return entry;
}

export function verifyFileAgainstManifest(
  manifest,
  filePath,
  expectedFileName = path.basename(filePath),
) {
  validateMobileManifest(manifest);
  const matches = manifest.artifacts.filter((artifact) => artifact.fileName === expectedFileName);
  if (matches.length !== 1) throw new Error(`Artifact not present in manifest: ${expectedFileName}`);
  const entry = matches[0];
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size !== entry.sizeBytes) {
    throw new Error(`Size mismatch for ${expectedFileName}`);
  }
  const actual = sha256File(filePath);
  if (actual !== entry.sha256) {
    throw new Error(`SHA-256 mismatch for ${expectedFileName}`);
  }
  return entry;
}
